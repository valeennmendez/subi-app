import { TEST_WEBHOOK_SECRET } from './setup.js';
import assert from 'node:assert/strict';
import { after, afterEach, beforeEach, describe, it, mock } from 'node:test';
import { app } from '../src/app.js';
import { withTransaction } from '../src/config/db.js';
import { releaseExpiredBookings } from '../src/services/booking.service.js';
import { findBooking, findTrip, pastExpiration } from './helpers/bookings.js';
import {
  closePool,
  pool,
  truncateBookingsTripsAndUsers,
} from './helpers/db.js';
import {
  DEFAULT_DEPOSIT_AMOUNT,
  assertNoUnexpectedFetchCalls,
  createReservation,
  createTrip,
  installPaymentFetch,
  paymentFetchCalls,
  registerUser,
  stubPayment,
  stubPaymentError,
  stubPaymentRawBody,
  stubPaymentThrow,
} from './helpers/payment-flow.js';
import {
  captureLogs,
  sendWebhook,
  signWebhook,
} from './helpers/webhook.js';

const PAYMENT_ID = '3131313131';
const PREVIOUS_PAYMENT_ID = 'pago-previo-confirmado';

const PAYMENT_CHECK_UNAVAILABLE_MESSAGE =
  'No pudimos verificar el pago con MercadoPago';
const WEBHOOK_UNAVAILABLE_MESSAGE = 'Webhook no disponible';

// Prefijo del service: se distingue del que usa el gateway al fallar la
// consulta ('Error al consultar el pago:').
const SERVICE_ERROR_MESSAGE = 'Error al procesar el webhook de pago:';

function createTimeoutError() {
  const error = new Error('La consulta del pago superó el tiempo de espera');
  error.name = 'TimeoutError';

  return error;
}

// Envuelve el aviso con la captura de logs, como en el test de confirmación.
async function runWebhook(paymentId, { requestId } = {}) {
  const logs = captureLogs();

  try {
    const response = await sendWebhook(app, { dataId: paymentId, requestId });

    return { response, logs };
  } finally {
    logs.restore();
  }
}

// Detalle que el service loguea con console.error. No incluye el pago, el
// monto ni ids de reserva.
function serviceErrorDetails(logs) {
  return logs.entries
    .filter(
      (entry) =>
        entry.level === 'error' && entry.args[0] === SERVICE_ERROR_MESSAGE,
    )
    .map((entry) => entry.args[1]);
}

// Viaje con un asiento tomado por la reserva del pasajero. El webhook no debe
// descontar ni devolver asientos.
async function createScenario(bookingOverrides = {}) {
  const driver = await registerUser();
  const passenger = await registerUser();
  const trip = await createTrip(driver.id, {
    totalSeats: 3,
    availableSeats: 2,
  });
  const booking = await createReservation({
    tripId: trip.id,
    passengerId: passenger.id,
    ...bookingOverrides,
  });

  return { driver, passenger, trip, booking };
}

describe('POST /api/payments/webhook: errores y garantías', () => {
  beforeEach(truncateBookingsTripsAndUsers);
  beforeEach(installPaymentFetch);
  afterEach(() => {
    try {
      assertNoUnexpectedFetchCalls();
    } finally {
      mock.restoreAll();
    }
  });
  after(closePool);

  it('responde 200 payment_id_en_uso si otra reserva pending ya usa el pago', async () => {
    const driver = await registerUser();
    const firstPassenger = await registerUser();
    const secondPassenger = await registerUser();
    const trip = await createTrip(driver.id, { totalSeats: 3 });
    const confirmedBooking = await createReservation({
      tripId: trip.id,
      passengerId: firstPassenger.id,
      status: 'confirmed',
      paymentId: PAYMENT_ID,
    });
    const pendingBooking = await createReservation({
      tripId: trip.id,
      passengerId: secondPassenger.id,
    });

    stubPayment(PAYMENT_ID, { external_reference: pendingBooking.id });

    const { response, logs } = await runWebhook(PAYMENT_ID);
    const storedPending = await findBooking(pendingBooking.id);
    const storedConfirmed = await findBooking(confirmedBooking.id);

    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { received: true });
    assert.deepEqual(logs.outcomes(), ['payment_id_en_uso']);
    assert.equal(storedPending.status, 'pending');
    assert.equal(storedPending.payment_id, null);
    assert.equal(storedConfirmed.status, 'confirmed');
    assert.equal(storedConfirmed.payment_id, PAYMENT_ID);
  });

  it('responde 200 payment_id_en_uso si una reserva expired ya usa el pago', async () => {
    const driver = await registerUser();
    const firstPassenger = await registerUser();
    const secondPassenger = await registerUser();
    const trip = await createTrip(driver.id, { totalSeats: 3 });
    const confirmedBooking = await createReservation({
      tripId: trip.id,
      passengerId: firstPassenger.id,
      status: 'confirmed',
      paymentId: PAYMENT_ID,
    });
    const expiredBooking = await createReservation({
      tripId: trip.id,
      passengerId: secondPassenger.id,
      status: 'expired',
      expiresAt: pastExpiration(),
    });

    stubPayment(PAYMENT_ID, { external_reference: expiredBooking.id });

    const { response, logs } = await runWebhook(PAYMENT_ID);
    const storedExpired = await findBooking(expiredBooking.id);
    const storedConfirmed = await findBooking(confirmedBooking.id);

    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { received: true });
    assert.deepEqual(logs.outcomes(), ['payment_id_en_uso']);
    assert.equal(storedExpired.status, 'expired');
    assert.equal(storedExpired.payment_id, null);
    assert.equal(storedConfirmed.status, 'confirmed');
    assert.equal(storedConfirmed.payment_id, PAYMENT_ID);
  });

  // Cada caso configura su propio doble de fetch y declara el motivo que el
  // service debe loguear, para que un fallo por otra vía no pase de casualidad.
  const GATEWAY_FAILURE_CASES = [
    {
      name: 'MercadoPago responde 404',
      stub: (paymentId) => stubPaymentError(paymentId, 404),
      responseStatus: 502,
      errorMessage: PAYMENT_CHECK_UNAVAILABLE_MESSAGE,
      reason: 'not_found',
    },
    {
      name: 'MercadoPago responde 429',
      stub: (paymentId) => stubPaymentError(paymentId, 429),
      responseStatus: 502,
      errorMessage: PAYMENT_CHECK_UNAVAILABLE_MESSAGE,
      reason: 'http_error',
      serviceHttpStatus: 429,
    },
    {
      name: 'MercadoPago responde 500',
      stub: (paymentId) => stubPaymentError(paymentId, 500),
      responseStatus: 502,
      errorMessage: PAYMENT_CHECK_UNAVAILABLE_MESSAGE,
      reason: 'http_error',
      serviceHttpStatus: 500,
    },
    {
      name: 'la consulta supera el tiempo de espera',
      stub: (paymentId) => stubPaymentThrow(paymentId, createTimeoutError()),
      responseStatus: 502,
      errorMessage: PAYMENT_CHECK_UNAVAILABLE_MESSAGE,
      reason: 'timeout',
    },
    {
      name: 'falla la conexión con MercadoPago',
      stub: (paymentId) =>
        stubPaymentThrow(paymentId, new TypeError('fetch failed')),
      responseStatus: 502,
      errorMessage: PAYMENT_CHECK_UNAVAILABLE_MESSAGE,
      reason: 'network_error',
    },
    {
      name: 'MercadoPago responde un cuerpo que no es JSON',
      stub: (paymentId) =>
        stubPaymentRawBody(paymentId, 'esto no es JSON'),
      responseStatus: 502,
      errorMessage: PAYMENT_CHECK_UNAVAILABLE_MESSAGE,
      reason: 'invalid_response',
    },
    {
      name: 'MercadoPago responde 401',
      stub: (paymentId) => stubPaymentError(paymentId, 401),
      responseStatus: 503,
      errorMessage: WEBHOOK_UNAVAILABLE_MESSAGE,
      reason: 'http_error',
      serviceHttpStatus: 401,
    },
    {
      name: 'MercadoPago responde 403',
      stub: (paymentId) => stubPaymentError(paymentId, 403),
      responseStatus: 503,
      errorMessage: WEBHOOK_UNAVAILABLE_MESSAGE,
      reason: 'http_error',
      serviceHttpStatus: 403,
    },
    {
      name: 'MercadoPago responde 400',
      stub: (paymentId) => stubPaymentError(paymentId, 400),
      responseStatus: 200,
      outcome: 'respuesta_mp_ignorada',
    },
    {
      name: 'MercadoPago responde 422',
      stub: (paymentId) => stubPaymentError(paymentId, 422),
      responseStatus: 200,
      outcome: 'respuesta_mp_ignorada',
    },
  ];

  for (const testCase of GATEWAY_FAILURE_CASES) {
    it(
      `${testCase.name}: responde ${testCase.responseStatus} sin tocar la reserva`,
      async () => {
        const { booking } = await createScenario();

        testCase.stub(PAYMENT_ID);

        const { response, logs } = await runWebhook(PAYMENT_ID);
        const stored = await findBooking(booking.id);

        assert.equal(response.status, testCase.responseStatus);

        if (testCase.errorMessage !== undefined) {
          assert.deepEqual(response.body, { error: testCase.errorMessage });
        } else {
          assert.deepEqual(response.body, { received: true });
        }

        if (testCase.outcome !== undefined) {
          assert.deepEqual(logs.outcomes(), [testCase.outcome]);
          assert.deepEqual(serviceErrorDetails(logs), []);
        } else {
          assert.deepEqual(logs.outcomes(), []);

          const details = serviceErrorDetails(logs);

          assert.equal(details.length, 1);
          assert.equal(details[0].reason, testCase.reason);

          if (testCase.serviceHttpStatus !== undefined) {
            assert.equal(details[0].httpStatus, testCase.serviceHttpStatus);
          }
        }

        assert.equal(paymentFetchCalls().length, 1);
        assert.equal(stored.status, 'pending');
        assert.equal(stored.payment_id, null);
      },
    );
  }

  it('confirma sin descontar asientos y sin barrer otras reservas vencidas', async () => {
    const driver = await registerUser();
    const firstPassenger = await registerUser();
    const secondPassenger = await registerUser();
    const trip = await createTrip(driver.id, {
      totalSeats: 3,
      availableSeats: 2,
    });
    const otherTrip = await createTrip(driver.id, {
      totalSeats: 2,
      availableSeats: 1,
    });
    const booking = await createReservation({
      tripId: trip.id,
      passengerId: firstPassenger.id,
    });
    const expiredOtherBooking = await createReservation({
      tripId: otherTrip.id,
      passengerId: secondPassenger.id,
      expiresAt: pastExpiration(),
    });

    stubPayment(PAYMENT_ID, { external_reference: booking.id });

    const { response, logs } = await runWebhook(PAYMENT_ID);
    const storedBooking = await findBooking(booking.id);
    const storedExpiredOther = await findBooking(expiredOtherBooking.id);
    const storedTrip = await findTrip(trip.id);
    const storedOtherTrip = await findTrip(otherTrip.id);

    assert.equal(response.status, 200);
    assert.deepEqual(logs.outcomes(), ['confirmado']);
    assert.equal(storedBooking.status, 'confirmed');
    assert.equal(storedBooking.payment_id, PAYMENT_ID);

    // El webhook no toca trips ni ejecuta el barrido.
    assert.equal(storedTrip.available_seats, 2);
    assert.equal(storedOtherTrip.available_seats, 1);
    assert.equal(storedExpiredOther.status, 'pending');
  });

  it('el barrido devuelve solo el asiento de la pending vencida, no el de la confirmada', async () => {
    const driver = await registerUser();
    const confirmedPassenger = await registerUser();
    const pendingPassenger = await registerUser();
    const trip = await createTrip(driver.id, {
      totalSeats: 3,
      availableSeats: 1,
    });
    const confirmedBooking = await createReservation({
      tripId: trip.id,
      passengerId: confirmedPassenger.id,
      expiresAt: pastExpiration(),
    });
    const pendingBooking = await createReservation({
      tripId: trip.id,
      passengerId: pendingPassenger.id,
      expiresAt: pastExpiration(),
    });

    stubPayment(PAYMENT_ID, { external_reference: confirmedBooking.id });

    const { response, logs } = await runWebhook(PAYMENT_ID);

    assert.equal(response.status, 200);
    assert.deepEqual(logs.outcomes(), ['confirmado']);
    assert.equal((await findTrip(trip.id)).available_seats, 1);

    const result = await withTransaction((client) =>
      releaseExpiredBookings(client, { tripIds: [trip.id] }),
    );
    const storedConfirmed = await findBooking(confirmedBooking.id);
    const storedPending = await findBooking(pendingBooking.id);
    const storedTrip = await findTrip(trip.id);

    assert.deepEqual(result, { releasedBookings: 1 });
    assert.equal(storedConfirmed.status, 'confirmed');
    assert.equal(storedConfirmed.payment_id, PAYMENT_ID);
    assert.equal(storedPending.status, 'expired');
    assert.equal(storedTrip.available_seats, 2);
  });

  it('no expone datos sensibles en los logs del flujo exitoso, de error y de advertencia', async () => {
    const { booking: firstBooking } = await createScenario();

    const requestId = 'request-id-sin-datos';
    const signature = signWebhook({
      dataId: PAYMENT_ID,
      requestId,
    });

    stubPayment(PAYMENT_ID, { external_reference: firstBooking.id });

    const success = await runWebhook(PAYMENT_ID, { requestId });

    assert.equal(success.response.status, 200);
    assert.deepEqual(success.logs.outcomes(), ['confirmado']);

    // El flujo de error es MercadoPago respondiendo 500: el service lo
    // convierte en 502.
    stubPaymentError(PAYMENT_ID, 500);

    const failure = await runWebhook(PAYMENT_ID, { requestId });

    assert.equal(failure.response.status, 502);

    // Flujo que loguea con nivel warn: una reserva confirmada con otro pago.
    const { booking: warnedBooking } = await createScenario({
      status: 'confirmed',
      paymentId: PREVIOUS_PAYMENT_ID,
    });

    stubPayment(PAYMENT_ID, { external_reference: warnedBooking.id });

    const warning = await runWebhook(PAYMENT_ID, { requestId });

    assert.equal(warning.response.status, 200);
    assert.deepEqual(warning.logs.outcomes(), ['confirmado_con_otro_pago']);

    const sensitiveValues = [
      PAYMENT_ID,
      firstBooking.id,
      warnedBooking.id,
      DEFAULT_DEPOSIT_AMOUNT,
      '123456',
      signature.hash,
      TEST_WEBHOOK_SECRET,
      process.env.MP_ACCESS_TOKEN,
    ];

    for (const logs of [success.logs, failure.logs, warning.logs]) {
      const serialized = logs.serialized();

      assert.notEqual(serialized, '[]');

      for (const [index, value] of sensitiveValues.entries()) {
        assert.equal(
          serialized.includes(value),
          false,
          `los logs no deben incluir el dato sensible ${index + 1}`,
        );
      }
    }
  });

  // Durante la ventana del mock no puede haber ninguna consulta del test:
  // pool.query puede llamar internamente a pool.connect, así que se restaura
  // el mock por referencia antes de volver a leer la base.
  async function expectDatabaseUnavailable(connectError) {
    const { booking } = await createScenario();

    stubPayment(PAYMENT_ID, { external_reference: booking.id });

    const connectMock = mock.method(pool, 'connect', async () => {
      throw connectError;
    });

    let result;
    let connectCalls = 0;

    try {
      result = await runWebhook(PAYMENT_ID);
      // Se guarda antes del restore: un mock que no intercepta nada no debe
      // pasar en silencio.
      connectCalls = connectMock.mock.callCount();
    } finally {
      connectMock.mock.restore();
    }

    const stored = await findBooking(booking.id);

    assert.ok(connectCalls >= 1, 'el mock de pool.connect debe usarse');
    assert.equal(result.response.status, 503);
    assert.deepEqual(result.response.body, {
      error: WEBHOOK_UNAVAILABLE_MESSAGE,
    });
    assert.equal(stored.status, 'pending');
    assert.equal(stored.payment_id, null);
  }

  it('responde 503 si no se puede conectar a la base', async () => {
    const refusedError = new Error('connect ECONNREFUSED');
    refusedError.code = 'ECONNREFUSED';

    await expectDatabaseUnavailable(refusedError);
  });

  it('responde 503 si la caída de la base llega envuelta en un AggregateError', async () => {
    const innerError = new Error('connect ECONNREFUSED');
    innerError.code = 'ECONNREFUSED';
    const aggregateError = new AggregateError(
      [innerError],
      'falló la conexión del pool',
    );

    // El error de nivel superior no tiene code: lo que se encuentra es
    // errors[0].code.
    assert.equal(aggregateError.code, undefined);

    await expectDatabaseUnavailable(aggregateError);
  });
});
