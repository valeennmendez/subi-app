import './setup.js';
import assert from 'node:assert/strict';
import { after, afterEach, beforeEach, describe, it, mock } from 'node:test';
import { app } from '../src/app.js';
import { findBooking, findTrip, pastExpiration } from './helpers/bookings.js';
import {
  closePool,
  truncateBookingsTripsAndUsers,
} from './helpers/db.js';
import {
  assertNoUnexpectedFetchCalls,
  createReservation,
  createTrip,
  installPaymentFetch,
  paymentFetchCalls,
  registerUser,
  stubPayment,
} from './helpers/payment-flow.js';
import { captureLogs, sendWebhook, webhookBody } from './helpers/webhook.js';

const PAYMENT_ID = '3131313131';
const OTHER_PAYMENT_ID = '4242424242';
const PREVIOUS_PAYMENT_ID = 'pago-previo-123';
const MISSING_BOOKING_ID = '99999999-9999-4999-8999-999999999999';

// Envuelve el aviso con la captura de logs. Con `logs` compartido no restaura:
// lo usa el caso concurrente, que necesita un único espía para dos requests.
async function runWebhook(paymentId, { body, logs: sharedLogs } = {}) {
  const logs = sharedLogs ?? captureLogs();
  const ownLogs = sharedLogs === undefined;

  try {
    const response = await sendWebhook(app, { dataId: paymentId, body });

    return { response, logs };
  } finally {
    if (ownLogs) {
      logs.restore();
    }
  }
}

// Viaje con un asiento ya tomado por una reserva del pasajero: el webhook no
// debe volver a descontar ni devolver asientos.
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

describe('POST /api/payments/webhook: confirmación de reservas', () => {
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

  it('confirma una reserva pending cuando el pago aprobado coincide con la seña', async () => {
    const { trip, booking } = await createScenario();

    stubPayment(PAYMENT_ID, { external_reference: booking.id });

    const { response, logs } = await runWebhook(PAYMENT_ID);
    const stored = await findBooking(booking.id);

    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { received: true });
    assert.deepEqual(logs.outcomes(), ['confirmado']);
    assert.equal(stored.status, 'confirmed');
    assert.equal(stored.payment_id, PAYMENT_ID);
    assert.equal((await findTrip(trip.id)).available_seats, 2);
    assert.equal(paymentFetchCalls().length, 1);
  });

  it('procesa dos veces el mismo aviso sin confirmar dos veces', async () => {
    const { trip, booking } = await createScenario();

    stubPayment(PAYMENT_ID, { external_reference: booking.id });

    const first = await runWebhook(PAYMENT_ID);
    const second = await runWebhook(PAYMENT_ID);
    const stored = await findBooking(booking.id);

    assert.equal(first.response.status, 200);
    assert.equal(second.response.status, 200);
    assert.deepEqual(first.logs.outcomes(), ['confirmado']);
    assert.deepEqual(second.logs.outcomes(), ['duplicado']);
    assert.equal(stored.status, 'confirmed');
    assert.equal(stored.payment_id, PAYMENT_ID);
    assert.equal((await findTrip(trip.id)).available_seats, 2);
  });

  it('con dos avisos concurrentes confirma una sola vez', async () => {
    const { trip, booking } = await createScenario();

    stubPayment(PAYMENT_ID, { external_reference: booking.id });

    // Un solo espía para los dos requests: dos captureLogs anidados se pisarían.
    const logs = captureLogs();
    let first;
    let second;

    try {
      [first, second] = await Promise.all([
        runWebhook(PAYMENT_ID, { logs }),
        runWebhook(PAYMENT_ID, { logs }),
      ]);
    } finally {
      logs.restore();
    }

    const stored = await findBooking(booking.id);

    assert.equal(first.response.status, 200);
    assert.equal(second.response.status, 200);
    assert.deepEqual(logs.outcomes().sort(), ['confirmado', 'duplicado']);
    assert.equal(stored.status, 'confirmed');
    assert.equal(stored.payment_id, PAYMENT_ID);
    assert.equal((await findTrip(trip.id)).available_seats, 2);
  });

  it('confirma una pending vencida si nadie ejecutó el barrido', async () => {
    const { trip, booking } = await createScenario({
      expiresAt: pastExpiration(),
    });

    stubPayment(PAYMENT_ID, { external_reference: booking.id });

    const { response, logs } = await runWebhook(PAYMENT_ID);
    const stored = await findBooking(booking.id);

    assert.equal(response.status, 200);
    assert.deepEqual(logs.outcomes(), ['confirmado']);
    assert.equal(stored.status, 'confirmed');
    assert.equal(stored.payment_id, PAYMENT_ID);
    assert.equal((await findTrip(trip.id)).available_seats, 2);
  });

  it('guarda el pago de una reserva expired sin revivirla', async () => {
    const { trip, booking } = await createScenario({
      status: 'expired',
      expiresAt: pastExpiration(),
    });

    stubPayment(PAYMENT_ID, { external_reference: booking.id });

    const { response, logs } = await runWebhook(PAYMENT_ID);
    const stored = await findBooking(booking.id);

    assert.equal(response.status, 200);
    assert.deepEqual(logs.outcomes(), ['vencida_pago_guardado']);
    assert.equal(stored.status, 'expired');
    assert.equal(stored.payment_id, PAYMENT_ID);
    assert.equal((await findTrip(trip.id)).available_seats, 2);
  });

  it('un reintento del mismo pago no pisa lo guardado y otro pago tampoco', async () => {
    const { booking } = await createScenario({
      status: 'expired',
      expiresAt: pastExpiration(),
    });

    stubPayment(PAYMENT_ID, { external_reference: booking.id });
    stubPayment(OTHER_PAYMENT_ID, { external_reference: booking.id });

    const first = await runWebhook(PAYMENT_ID);
    const repeated = await runWebhook(PAYMENT_ID);
    const different = await runWebhook(OTHER_PAYMENT_ID);
    const stored = await findBooking(booking.id);

    assert.equal(first.response.status, 200);
    assert.equal(repeated.response.status, 200);
    assert.equal(different.response.status, 200);
    assert.deepEqual(first.logs.outcomes(), ['vencida_pago_guardado']);
    assert.deepEqual(repeated.logs.outcomes(), ['vencida_duplicado']);
    assert.deepEqual(different.logs.outcomes(), ['vencida_pago_ya_guardado']);
    assert.equal(stored.status, 'expired');
    assert.equal(stored.payment_id, PAYMENT_ID);
  });

  it('no toca una reserva cancelada por el pasajero', async () => {
    const { booking } = await createScenario({
      status: 'cancelled_by_passenger',
    });

    stubPayment(PAYMENT_ID, { external_reference: booking.id });

    const { response, logs } = await runWebhook(PAYMENT_ID);
    const stored = await findBooking(booking.id);

    assert.equal(response.status, 200);
    assert.deepEqual(logs.outcomes(), ['cancelada_por_pasajero']);
    assert.equal(stored.status, 'cancelled_by_passenger');
    assert.equal(stored.payment_id, null);
  });

  it('no pisa el pago de una reserva confirmada con otro pago', async () => {
    const { booking } = await createScenario({
      status: 'confirmed',
      paymentId: PREVIOUS_PAYMENT_ID,
    });

    stubPayment(PAYMENT_ID, { external_reference: booking.id });

    const { response, logs } = await runWebhook(PAYMENT_ID);
    const stored = await findBooking(booking.id);

    assert.equal(response.status, 200);
    assert.deepEqual(logs.outcomes(), ['confirmado_con_otro_pago']);
    assert.equal(stored.status, 'confirmed');
    assert.equal(stored.payment_id, PREVIOUS_PAYMENT_ID);
  });

  // amountToCents acepta solo dígitos y hasta dos decimales: -5 no matchea
  // (monto_invalido) y 0 matchea pero nunca iguala una seña > 0.
  const AMOUNT_CASES = [
    {
      name: 'un monto distinto',
      payment: { transaction_amount: 1000 },
      outcome: 'monto_distinto',
    },
    {
      name: 'una moneda distinta de ARS',
      payment: { currency_id: 'USD' },
      outcome: 'moneda_distinta',
    },
    {
      name: "un monto no parseable como '1e2'",
      payment: { transaction_amount: '1e2' },
      outcome: 'monto_invalido',
    },
    {
      name: 'un monto negativo',
      payment: { transaction_amount: -5 },
      outcome: 'monto_invalido',
    },
    {
      name: 'un monto cero',
      payment: { transaction_amount: 0 },
      outcome: 'monto_distinto',
    },
  ];

  for (const { name, payment, outcome } of AMOUNT_CASES) {
    it(`responde 200 sin confirmar con ${name}`, async () => {
      const { booking } = await createScenario();

      stubPayment(PAYMENT_ID, {
        external_reference: booking.id,
        ...payment,
      });

      const { response, logs } = await runWebhook(PAYMENT_ID);
      const stored = await findBooking(booking.id);

      assert.equal(response.status, 200);
      assert.deepEqual(logs.outcomes(), [outcome]);
      assert.equal(stored.status, 'pending');
      assert.equal(stored.payment_id, null);
    });
  }

  for (const status of ['rejected', 'in_process', 'pending']) {
    it(`responde 200 sin confirmar si el pago está en estado ${status}`, async () => {
      const { booking } = await createScenario();

      stubPayment(PAYMENT_ID, {
        status,
        external_reference: booking.id,
      });

      const { response, logs } = await runWebhook(PAYMENT_ID);
      const stored = await findBooking(booking.id);

      assert.equal(response.status, 200);
      assert.deepEqual(logs.outcomes(), ['pago_no_aprobado']);
      assert.equal(stored.status, 'pending');
      assert.equal(stored.payment_id, null);
    });
  }

  const INVALID_REFERENCES = [
    { name: 'null', value: null },
    { name: 'no UUID', value: 'no-es-un-uuid' },
  ];

  for (const { name, value } of INVALID_REFERENCES) {
    it(`responde 200 si external_reference es ${name}`, async () => {
      const { booking } = await createScenario();

      stubPayment(PAYMENT_ID, { external_reference: value });

      const { response, logs } = await runWebhook(PAYMENT_ID);
      const stored = await findBooking(booking.id);

      assert.equal(response.status, 200);
      assert.deepEqual(logs.outcomes(), ['referencia_invalida']);
      assert.equal(stored.status, 'pending');
      assert.equal(stored.payment_id, null);
    });
  }

  it('responde 200 si el UUID de la referencia no existe', async () => {
    const { booking } = await createScenario();

    stubPayment(PAYMENT_ID, { external_reference: MISSING_BOOKING_ID });

    const { response, logs } = await runWebhook(PAYMENT_ID);
    const stored = await findBooking(booking.id);

    assert.equal(response.status, 200);
    assert.deepEqual(logs.outcomes(), ['booking_inexistente']);
    assert.equal(stored.status, 'pending');
    assert.equal(stored.payment_id, null);
  });

  it('no confía en el cuerpo del aviso: manda approved y la API responde rejected', async () => {
    const { booking } = await createScenario();

    stubPayment(PAYMENT_ID, {
      status: 'rejected',
      external_reference: booking.id,
    });

    const body = {
      ...webhookBody(PAYMENT_ID),
      status: 'approved',
      data: { id: PAYMENT_ID, status: 'approved' },
    };

    const { response, logs } = await runWebhook(PAYMENT_ID, { body });
    const stored = await findBooking(booking.id);

    assert.equal(response.status, 200);
    assert.deepEqual(logs.outcomes(), ['pago_no_aprobado']);
    assert.equal(stored.status, 'pending');
    assert.equal(stored.payment_id, null);
  });
});
