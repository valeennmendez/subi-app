import './setup.js';
import assert from 'node:assert/strict';
import { after, afterEach, beforeEach, describe, it, mock } from 'node:test';
import request from 'supertest';
import { app } from '../src/app.js';
import { MAX_ITEM_TITLE_LENGTH } from '../src/services/mercadopago.gateway.js';
import { buildUser, newAgent } from './helpers/auth.js';
import {
  createBooking,
  findBooking,
  findBookingByTripAndPassenger,
  findTrip,
  pastExpiration,
  setAvailableSeats,
} from './helpers/bookings.js';
import {
  closePool,
  pool,
  truncateBookingsTripsAndUsers,
} from './helpers/db.js';
import {
  NONEXISTENT_USER_ID,
  signTestToken,
  VALID_UUID,
} from './helpers/tokens.js';
import { buildFutureTrip, insertTrip } from './helpers/trips.js';

const MINUTE_MS = 60 * 1000;
const MISSING_TRIP_ID = '44444444-4444-4444-8444-444444444444';
const PREFERENCE_ID = 'pref-test-123';
const PAYMENT_URL = `https://www.mercadopago.com/mla/checkout/start?pref_id=${PREFERENCE_ID}`;
const PAYMENT_FAILURE_MESSAGE =
  'No pudimos iniciar el pago. Intentá de nuevo en unos minutos.';

const BOOKING_KEYS = [
  'id',
  'trip_id',
  'seats_reserved',
  'deposit_amount',
  'status',
  'expires_at',
  'created_at',
];

let fetchCalls;
let fetchHandler;

function jsonResponse(payload, status = 201) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function successfulPreferenceResponse() {
  return jsonResponse({ id: PREFERENCE_ID, init_point: PAYMENT_URL });
}

// Cada test arranca con un fetch exitoso; si necesita simular un fallo,
// reemplaza fetchHandler. afterEach restaura el fetch original con
// mock.restoreAll().
function installFetchStub() {
  fetchCalls = [];
  fetchHandler = () => successfulPreferenceResponse();

  mock.method(globalThis, 'fetch', async (url, init) => {
    fetchCalls.push({ url, init });
    return fetchHandler(url, init);
  });
}

// Solo para tests donde el error es esperado. Se restaura en un finally.
function silenceConsoleError() {
  const logs = [];
  const consoleError = mock.method(console, 'error', (...args) => {
    logs.push(args);
  });

  return {
    logs,
    restore() {
      consoleError.mock.restore();
    },
  };
}

const GATEWAY_FAILURES = [
  {
    name: 'responde 500',
    reason: 'http_error',
    httpStatus: 500,
    handler: () => jsonResponse({ message: 'detalle' }, 500),
  },
  {
    name: 'lanza un error de red',
    reason: 'network_error',
    httpStatus: null,
    handler: async () => {
      throw new TypeError('fetch failed');
    },
  },
  {
    name: 'supera el timeout',
    reason: 'timeout',
    httpStatus: null,
    handler: async () => {
      const error = new Error('timeout');
      error.name = 'TimeoutError';
      throw error;
    },
  },
];

async function registerAgent(email) {
  const agent = newAgent();
  const response = await agent
    .post('/api/auth/register')
    .send(buildUser({ email }));

  assert.equal(response.status, 201);

  return { agent, user: response.body.user };
}

async function createTripAs(agent, overrides = {}) {
  const response = await agent
    .post('/api/trips')
    .send(buildFutureTrip(overrides));

  assert.equal(response.status, 201);

  return response.body.trip;
}

function bookAs(agent, tripId, seatsReserved) {
  return agent
    .post('/api/bookings')
    .send({ trip_id: tripId, seats_reserved: seatsReserved });
}

async function countBookings(tripId) {
  const { rows } = await pool.query(
    'SELECT count(*)::int AS count FROM bookings WHERE trip_id = $1',
    [tripId],
  );

  return rows[0].count;
}

async function setTripStatus(tripId, status) {
  await pool.query('UPDATE trips SET status = $1 WHERE id = $2', [
    status,
    tripId,
  ]);
}

async function setBookingStatus(bookingId, status) {
  await pool.query('UPDATE bookings SET status = $1 WHERE id = $2', [
    status,
    bookingId,
  ]);
}

async function setBookingExpiration(bookingId, expiresAt) {
  await pool.query('UPDATE bookings SET expires_at = $1 WHERE id = $2', [
    expiresAt,
    bookingId,
  ]);
}

function statusesOf(...responses) {
  return responses
    .map((response) => response.status)
    .sort((first, second) => first - second);
}

describe('POST /api/bookings', () => {
  beforeEach(async () => {
    await truncateBookingsTripsAndUsers();
    installFetchStub();
  });
  afterEach(() => {
    mock.restoreAll();
  });
  after(closePool);

  it('crea la reserva pending, calcula la seña, descuenta asientos y devuelve el pago', async () => {
    const driver = await registerAgent('qa.create.happy.driver@example.com');
    const passenger = await registerAgent(
      'qa.create.happy.passenger@example.com',
    );
    const trip = await createTripAs(driver.agent, {
      total_seats: 3,
      price_per_seat: 1500,
      origin_city: 'Rosario',
      destination_city: 'Córdoba',
    });

    const response = await bookAs(passenger.agent, trip.id, 2);

    assert.equal(response.status, 201);
    assert.deepEqual(Object.keys(response.body), ['booking', 'payment_url']);
    assert.equal(response.body.payment_url, PAYMENT_URL);

    const { booking } = response.body;

    assert.deepEqual(Object.keys(booking).sort(), BOOKING_KEYS.slice().sort());
    assert.equal(booking.trip_id, trip.id);
    assert.equal(booking.seats_reserved, 2);
    assert.equal(booking.deposit_amount, '450.00');
    assert.equal(booking.status, 'pending');
    assert.ok(booking.id);
    assert.ok(booking.created_at);

    const expectedExpiration = Date.now() + 20 * MINUTE_MS;
    const difference = Math.abs(
      Date.parse(booking.expires_at) - expectedExpiration,
    );

    assert.ok(
      difference <= 2 * MINUTE_MS,
      `expires_at debe estar cerca de ahora + 20 minutos (diferencia: ${difference} ms)`,
    );

    assert.equal((await findTrip(trip.id)).available_seats, 1);

    const storedBooking = await findBooking(booking.id);

    assert.equal(storedBooking.deposit_amount, booking.deposit_amount);
    assert.equal(storedBooking.deposit_amount, '450.00');
    assert.equal(storedBooking.status, 'pending');
    assert.equal(storedBooking.seats_reserved, 2);
    assert.equal(storedBooking.preference_id, PREFERENCE_ID);

    assert.equal(fetchCalls.length, 1);

    const { url, init } = fetchCalls[0];
    const body = JSON.parse(init.body);

    assert.equal(url, 'https://api.mercadopago.com/checkout/preferences');
    assert.equal(init.method, 'POST');
    assert.equal(body.external_reference, booking.id);
    assert.equal(body.items[0].title, 'Seña: Rosario → Córdoba');
    assert.equal(typeof body.items[0].unit_price, 'number');
    assert.equal(body.items[0].unit_price, 450);
    assert.equal(
      Date.parse(body.expiration_date_to),
      Date.parse(booking.expires_at),
    );
  });

  it('responde 401 sin cookie', async () => {
    const response = await request(app)
      .post('/api/bookings')
      .send({ trip_id: VALID_UUID, seats_reserved: 1 });

    assert.equal(response.status, 401);
    assert.deepEqual(response.body, { error: 'No autenticado' });
    assert.equal(fetchCalls.length, 0);
  });

  it('responde 401 con un token válido de un usuario inexistente', async () => {
    const driver = await registerAgent('qa.create.ghost.driver@example.com');
    const trip = await createTripAs(driver.agent);
    const token = signTestToken({
      id: NONEXISTENT_USER_ID,
      email: 'qa.create.ghost@example.com',
    });

    const response = await request(app)
      .post('/api/bookings')
      .set('Cookie', `token=${token}`)
      .send({ trip_id: trip.id, seats_reserved: 1 });

    assert.equal(response.status, 401);
    assert.deepEqual(response.body, { error: 'No autenticado' });
    assert.equal(await countBookings(trip.id), 0);
    assert.equal((await findTrip(trip.id)).available_seats, 3);
    assert.equal(fetchCalls.length, 0);
  });

  const invalidPayloads = [
    {
      name: 'un trip_id que no es UUID',
      payload: { trip_id: 'no-es-un-uuid', seats_reserved: 1 },
      message: 'El id del viaje no es válido',
    },
    {
      name: 'seats_reserved en 0',
      payload: { trip_id: VALID_UUID, seats_reserved: 0 },
      message: 'Debe reservarse al menos 1 asiento',
    },
    {
      name: 'seats_reserved con decimales',
      payload: { trip_id: VALID_UUID, seats_reserved: 1.5 },
      message: 'La cantidad de asientos debe ser un número entero',
    },
    {
      name: 'seats_reserved en 9',
      payload: { trip_id: VALID_UUID, seats_reserved: 9 },
      message: 'No se pueden reservar más de 8 asientos',
    },
    {
      name: 'seats_reserved como string',
      payload: { trip_id: VALID_UUID, seats_reserved: '2' },
      message: 'La cantidad de asientos debe ser un número entero',
    },
    {
      name: 'la falta de trip_id',
      payload: { seats_reserved: 1 },
      message: 'El viaje es obligatorio',
    },
    {
      name: 'la falta de seats_reserved',
      payload: { trip_id: VALID_UUID },
      message: 'La cantidad de asientos es obligatoria',
    },
    {
      name: 'un campo extra',
      payload: {
        trip_id: VALID_UUID,
        seats_reserved: 1,
        passenger_id: NONEXISTENT_USER_ID,
      },
      message: 'El campo "passenger_id" no está permitido',
    },
  ];

  for (const [index, { name, payload, message }] of invalidPayloads.entries()) {
    it(`rechaza ${name}`, async () => {
      const { agent } = await registerAgent(
        `qa.create.invalid.${index}@example.com`,
      );

      const response = await agent.post('/api/bookings').send(payload);

      assert.equal(response.status, 400);
      assert.deepEqual(response.body, { error: message });
      assert.equal(fetchCalls.length, 0);
    });
  }

  it('responde 404 si el viaje no existe', async () => {
    const passenger = await registerAgent(
      'qa.create.missing.passenger@example.com',
    );

    const response = await bookAs(passenger.agent, MISSING_TRIP_ID, 1);

    assert.equal(response.status, 404);
    assert.deepEqual(response.body, { error: 'Viaje no encontrado' });
    assert.equal(fetchCalls.length, 0);
  });

  it('responde 409 si el viaje está cancelado', async () => {
    const driver = await registerAgent(
      'qa.create.cancelled.driver@example.com',
    );
    const passenger = await registerAgent(
      'qa.create.cancelled.passenger@example.com',
    );
    const trip = await createTripAs(driver.agent);

    await setTripStatus(trip.id, 'cancelled');

    const response = await bookAs(passenger.agent, trip.id, 1);

    assert.equal(response.status, 409);
    assert.deepEqual(response.body, {
      error: 'El viaje no está disponible para reservar',
    });
    assert.equal(await countBookings(trip.id), 0);
    assert.equal(fetchCalls.length, 0);
  });

  it('responde 409 si el viaje está completado', async () => {
    const driver = await registerAgent(
      'qa.create.completed.driver@example.com',
    );
    const passenger = await registerAgent(
      'qa.create.completed.passenger@example.com',
    );
    const trip = await createTripAs(driver.agent);

    await setTripStatus(trip.id, 'completed');

    const response = await bookAs(passenger.agent, trip.id, 1);

    assert.equal(response.status, 409);
    assert.deepEqual(response.body, {
      error: 'El viaje no está disponible para reservar',
    });
    assert.equal(await countBookings(trip.id), 0);
    assert.equal(fetchCalls.length, 0);
  });

  it('responde 409 si el viaje ya salió', async () => {
    const driver = await registerAgent('qa.create.past.driver@example.com');
    const passenger = await registerAgent(
      'qa.create.past.passenger@example.com',
    );
    const trip = await insertTrip({
      driverId: driver.user.id,
      departureTime: new Date(Date.now() - 60 * MINUTE_MS),
      totalSeats: 3,
      availableSeats: 3,
    });

    const response = await bookAs(passenger.agent, trip.id, 1);

    assert.equal(response.status, 409);
    assert.deepEqual(response.body, { error: 'El viaje ya salió' });
    assert.equal(await countBookings(trip.id), 0);
    assert.equal(fetchCalls.length, 0);
  });

  it('responde 403 si el conductor intenta reservar su propio viaje', async () => {
    const driver = await registerAgent('qa.create.own.driver@example.com');
    const trip = await createTripAs(driver.agent);

    const response = await bookAs(driver.agent, trip.id, 1);

    assert.equal(response.status, 403);
    assert.deepEqual(response.body, {
      error: 'No podés reservar tu propio viaje',
    });
    assert.equal(await countBookings(trip.id), 0);
    assert.equal(fetchCalls.length, 0);
  });

  it('responde 409 si no hay asientos disponibles', async () => {
    const driver = await registerAgent('qa.create.noseats.driver@example.com');
    const passenger = await registerAgent(
      'qa.create.noseats.passenger@example.com',
    );
    const trip = await createTripAs(driver.agent, { total_seats: 2 });

    await setAvailableSeats(trip.id, 0);

    const response = await bookAs(passenger.agent, trip.id, 1);

    assert.equal(response.status, 409);
    assert.deepEqual(response.body, { error: 'No hay asientos suficientes' });
    assert.equal(await countBookings(trip.id), 0);
    assert.equal((await findTrip(trip.id)).available_seats, 0);
    assert.equal(fetchCalls.length, 0);
  });

  it('responde 409 si se piden más asientos que los disponibles', async () => {
    const driver = await registerAgent('qa.create.few.driver@example.com');
    const passenger = await registerAgent(
      'qa.create.few.passenger@example.com',
    );
    const trip = await createTripAs(driver.agent, { total_seats: 3 });

    await setAvailableSeats(trip.id, 1);

    const response = await bookAs(passenger.agent, trip.id, 2);

    assert.equal(response.status, 409);
    assert.deepEqual(response.body, { error: 'No hay asientos suficientes' });
    assert.equal(await countBookings(trip.id), 0);
    assert.equal((await findTrip(trip.id)).available_seats, 1);
    assert.equal(fetchCalls.length, 0);
  });

  for (const [index, failure] of GATEWAY_FAILURES.entries()) {
    it(`responde 502, compensa y permite reintentar si el gateway ${failure.name}`, async () => {
      const driver = await registerAgent(
        `qa.create.gateway.${index}.driver@example.com`,
      );
      const passenger = await registerAgent(
        `qa.create.gateway.${index}.passenger@example.com`,
      );
      const trip = await createTripAs(driver.agent, { total_seats: 3 });

      let attempts = 0;

      fetchHandler = () => {
        attempts += 1;

        if (attempts === 1) {
          return failure.handler();
        }

        return successfulPreferenceResponse();
      };

      const consoleError = silenceConsoleError();
      let response;

      try {
        response = await bookAs(passenger.agent, trip.id, 1);
      } finally {
        consoleError.restore();
      }

      assert.equal(response.status, 502);
      assert.deepEqual(response.body, { error: PAYMENT_FAILURE_MESSAGE });

      const serializedError = JSON.stringify(response.body);

      assert.equal(serializedError.includes('test-access-token'), false);
      assert.equal(serializedError.includes('reason'), false);

      const serviceLogs = consoleError.logs.filter(
        (args) => args[0] === 'Error al iniciar el pago:',
      );

      assert.equal(serviceLogs.length, 1);
      assert.deepEqual(serviceLogs[0][1], {
        name: 'PaymentGatewayError',
        reason: failure.reason,
        httpStatus: failure.httpStatus,
      });

      const failedBooking = await findBookingByTripAndPassenger(
        trip.id,
        passenger.user.id,
      );

      assert.equal(failedBooking.status, 'expired');
      assert.equal((await findTrip(trip.id)).available_seats, 3);

      const retry = await bookAs(passenger.agent, trip.id, 1);

      assert.equal(retry.status, 201);
      assert.equal(retry.body.booking.status, 'pending');
      assert.equal(retry.body.booking.trip_id, trip.id);
      assert.ok(retry.body.payment_url);
      assert.equal((await findTrip(trip.id)).available_seats, 2);
      assert.equal(fetchCalls.length, 2);
    });
  }

  it('responde 502 y deja la reserva pending si la compensación rompe la invariante', async () => {
    const driver = await registerAgent(
      'qa.create.compensation.driver@example.com',
    );
    const passenger = await registerAgent(
      'qa.create.compensation.passenger@example.com',
    );
    const trip = await createTripAs(driver.agent, { total_seats: 1 });

    // Rompe la invariante justo antes de que el gateway devuelva el 500: la
    // compensación no debe poder devolver el asiento y hace ROLLBACK.
    fetchHandler = async () => {
      await setAvailableSeats(trip.id, trip.total_seats);
      return jsonResponse({ message: 'detalle' }, 500);
    };

    const consoleError = silenceConsoleError();
    let response;

    try {
      response = await bookAs(passenger.agent, trip.id, 1);
    } finally {
      consoleError.restore();
    }

    assert.equal(response.status, 502);
    assert.deepEqual(response.body, { error: PAYMENT_FAILURE_MESSAGE });

    const serializedError = JSON.stringify(response.body);

    assert.equal(serializedError.includes('test-access-token'), false);
    assert.equal(serializedError.includes('reason'), false);

    const storedBooking = await findBookingByTripAndPassenger(
      trip.id,
      passenger.user.id,
    );

    assert.equal(storedBooking.status, 'pending');
    assert.equal((await findTrip(trip.id)).available_seats, 1);
    assert.ok(
      consoleError.logs.some(
        (args) =>
          args[0] === 'Error al compensar la reserva:' &&
          args[1]?.name === 'Error' &&
          args[1]?.code === null,
      ),
    );
  });

  it('no devuelve asientos si la reserva ya fue confirmada antes de compensar', async () => {
    const driver = await registerAgent(
      'qa.create.confirmed-race.driver@example.com',
    );
    const passenger = await registerAgent(
      'qa.create.confirmed-race.passenger@example.com',
    );
    const trip = await createTripAs(driver.agent, { total_seats: 3 });

    fetchHandler = async () => {
      const createdBooking = await findBookingByTripAndPassenger(
        trip.id,
        passenger.user.id,
      );

      await pool.query(
        `UPDATE bookings
         SET status = 'confirmed', payment_id = $1
         WHERE id = $2`,
        ['test-payment-compensation-race', createdBooking.id],
      );

      return jsonResponse({ message: 'detalle' }, 500);
    };

    const consoleError = silenceConsoleError();
    let response;

    try {
      response = await bookAs(passenger.agent, trip.id, 1);
    } finally {
      consoleError.restore();
    }

    assert.equal(response.status, 502);
    assert.deepEqual(response.body, { error: PAYMENT_FAILURE_MESSAGE });

    const serializedError = JSON.stringify(response.body);

    assert.equal(serializedError.includes('test-access-token'), false);
    assert.equal(serializedError.includes('reason'), false);

    const storedBooking = await findBookingByTripAndPassenger(
      trip.id,
      passenger.user.id,
    );

    assert.equal(storedBooking.status, 'confirmed');
    assert.equal(storedBooking.payment_id, 'test-payment-compensation-race');
    assert.equal((await findTrip(trip.id)).available_seats, 2);
  });

  it('responde 201 si falla el guardado de preference_id', async () => {
    const driver = await registerAgent(
      'qa.create.preference-save.driver@example.com',
    );
    const passenger = await registerAgent(
      'qa.create.preference-save.passenger@example.com',
    );
    const trip = await createTripAs(driver.agent, { total_seats: 3 });
    const longPreferenceId = 'x'.repeat(300);

    fetchHandler = () =>
      jsonResponse({
        id: longPreferenceId,
        init_point: PAYMENT_URL,
      });

    const consoleError = silenceConsoleError();
    let response;

    try {
      response = await bookAs(passenger.agent, trip.id, 1);
    } finally {
      consoleError.restore();
    }

    assert.equal(response.status, 201);
    assert.equal(response.body.payment_url, PAYMENT_URL);

    const storedBooking = await findBooking(response.body.booking.id);

    assert.equal(storedBooking.status, 'pending');
    assert.equal(storedBooking.preference_id, null);
    assert.ok(
      consoleError.logs.some(
        (args) =>
          args[0] === 'Error al guardar el id de la preferencia:' &&
          args[1]?.code === '22001',
      ),
    );
  });

  it('recorta el título de la preferencia a MAX_ITEM_TITLE_LENGTH sin partir caracteres', async () => {
    const driver = await registerAgent('qa.create.title.driver@example.com');
    const passenger = await registerAgent(
      'qa.create.title.passenger@example.com',
    );
    const originCity = 'á'.repeat(120);
    const destinationCity = 'é'.repeat(120);
    const trip = await createTripAs(driver.agent, {
      total_seats: 3,
      origin_city: originCity,
      destination_city: destinationCity,
    });

    const response = await bookAs(passenger.agent, trip.id, 1);

    assert.equal(response.status, 201);
    assert.equal(fetchCalls.length, 1);

    const body = JSON.parse(fetchCalls[0].init.body);
    const fullTitle = `Seña: ${originCity} → ${destinationCity}`;
    const expectedTitle = Array.from(fullTitle)
      .slice(0, MAX_ITEM_TITLE_LENGTH)
      .join('');

    assert.equal(
      Array.from(body.items[0].title).length,
      MAX_ITEM_TITLE_LENGTH,
    );
    assert.equal(body.items[0].title, expectedTitle);
  });

  it('responde 409 si el pasajero ya tiene una reserva activa', async () => {
    const driver = await registerAgent('qa.create.dup.driver@example.com');
    const passenger = await registerAgent(
      'qa.create.dup.passenger@example.com',
    );
    const trip = await createTripAs(driver.agent, { total_seats: 3 });

    const first = await bookAs(passenger.agent, trip.id, 1);
    const callsAfterFirst = fetchCalls.length;
    const second = await bookAs(passenger.agent, trip.id, 1);

    assert.equal(first.status, 201);
    assert.equal(callsAfterFirst, 1);
    assert.equal(second.status, 409);
    assert.deepEqual(second.body, {
      error: 'Ya tenés una reserva activa para este viaje',
    });
    assert.equal(fetchCalls.length, callsAfterFirst);
    assert.equal(await countBookings(trip.id), 1);
    assert.equal((await findTrip(trip.id)).available_seats, 2);
  });

  it('permite reservar de nuevo si la reserva anterior está vencida', async () => {
    const driver = await registerAgent('qa.create.expired.driver@example.com');
    const passenger = await registerAgent(
      'qa.create.expired.passenger@example.com',
    );
    const trip = await createTripAs(driver.agent, { total_seats: 3 });

    const first = await bookAs(passenger.agent, trip.id, 1);

    assert.equal(first.status, 201);
    assert.equal(fetchCalls.length, 1);

    await setBookingExpiration(first.body.booking.id, pastExpiration());

    const second = await bookAs(passenger.agent, trip.id, 1);

    assert.equal(second.status, 201);
    assert.equal(fetchCalls.length, 2);
    assert.equal((await findBooking(first.body.booking.id)).status, 'expired');
    assert.equal(second.body.booking.status, 'pending');
    assert.equal(await countBookings(trip.id), 2);
    assert.equal((await findTrip(trip.id)).available_seats, 2);
  });

  it('prioriza la reserva duplicada sobre la falta de asientos', async () => {
    const driver = await registerAgent('qa.create.priority.driver@example.com');
    const passenger = await registerAgent(
      'qa.create.priority.passenger@example.com',
    );
    const trip = await createTripAs(driver.agent, { total_seats: 1 });

    const first = await bookAs(passenger.agent, trip.id, 1);
    const callsAfterFirst = fetchCalls.length;
    const second = await bookAs(passenger.agent, trip.id, 1);

    assert.equal(first.status, 201);
    assert.equal(callsAfterFirst, 1);
    assert.equal(second.status, 409);
    assert.deepEqual(second.body, {
      error: 'Ya tenés una reserva activa para este viaje',
    });
    assert.equal(fetchCalls.length, callsAfterFirst);
    assert.equal(await countBookings(trip.id), 1);
  });

  it('permite reservar de nuevo si la reserva anterior fue cancelada', async () => {
    const driver = await registerAgent('qa.create.cancel.driver@example.com');
    const passenger = await registerAgent(
      'qa.create.cancel.passenger@example.com',
    );
    const trip = await createTripAs(driver.agent, { total_seats: 3 });

    const first = await bookAs(passenger.agent, trip.id, 1);

    assert.equal(first.status, 201);
    assert.equal(fetchCalls.length, 1);

    await setBookingStatus(first.body.booking.id, 'cancelled_by_passenger');
    await setAvailableSeats(trip.id, 3);

    const second = await bookAs(passenger.agent, trip.id, 1);

    assert.equal(second.status, 201);
    assert.equal(fetchCalls.length, 2);
    assert.equal(
      (await findBooking(first.body.booking.id)).status,
      'cancelled_by_passenger',
    );
    assert.equal(await countBookings(trip.id), 2);
    assert.equal((await findTrip(trip.id)).available_seats, 2);
  });

  it('ejecuta el barrido dentro de la reserva y libera la vencida', async () => {
    const driver = await registerAgent('qa.create.sweep.driver@example.com');
    const oldPassenger = await registerAgent(
      'qa.create.sweep.old@example.com',
    );
    const newPassenger = await registerAgent(
      'qa.create.sweep.new@example.com',
    );
    const trip = await createTripAs(driver.agent, { total_seats: 1 });

    const expiredBooking = await createBooking({
      tripId: trip.id,
      passengerId: oldPassenger.user.id,
      seatsReserved: 1,
      expiresAt: pastExpiration(),
    });

    await setAvailableSeats(trip.id, 0);

    const response = await bookAs(newPassenger.agent, trip.id, 1);

    assert.equal(response.status, 201);
    assert.equal(fetchCalls.length, 1);
    assert.equal((await findBooking(expiredBooking.id)).status, 'expired');
    assert.equal(response.body.booking.status, 'pending');
    assert.equal(await countBookings(trip.id), 2);
    assert.equal((await findTrip(trip.id)).available_seats, 0);
  });

  it('con dos pasajeros y un solo asiento, solo uno reserva', async () => {
    const driver = await registerAgent('qa.create.race.driver@example.com');
    const firstPassenger = await registerAgent(
      'qa.create.race.first@example.com',
    );
    const secondPassenger = await registerAgent(
      'qa.create.race.second@example.com',
    );
    const trip = await createTripAs(driver.agent, { total_seats: 1 });

    const responses = await Promise.all([
      bookAs(firstPassenger.agent, trip.id, 1),
      bookAs(secondPassenger.agent, trip.id, 1),
    ]);

    assert.deepEqual(statusesOf(...responses), [201, 409]);

    const rejected = responses.find((response) => response.status === 409);

    assert.deepEqual(rejected.body, { error: 'No hay asientos suficientes' });
    assert.equal(await countBookings(trip.id), 1);
    assert.equal((await findTrip(trip.id)).available_seats, 0);
    assert.equal(fetchCalls.length, 1);
  });

  it('con dos pedidos idénticos simultáneos, uno solo reserva', async () => {
    const driver = await registerAgent('qa.create.double.driver@example.com');
    const passenger = await registerAgent(
      'qa.create.double.passenger@example.com',
    );
    const trip = await createTripAs(driver.agent, { total_seats: 2 });

    const responses = await Promise.all([
      bookAs(passenger.agent, trip.id, 1),
      bookAs(passenger.agent, trip.id, 1),
    ]);

    assert.deepEqual(statusesOf(...responses), [201, 409]);

    const rejected = responses.find((response) => response.status === 409);

    assert.deepEqual(rejected.body, {
      error: 'Ya tenés una reserva activa para este viaje',
    });
    assert.equal(await countBookings(trip.id), 1);
    assert.equal((await findTrip(trip.id)).available_seats, 1);
    assert.equal(fetchCalls.length, 1);
  });

  it('si el barrido falla, aborta la reserva y responde 500', async () => {
    const driver = await registerAgent('qa.create.broken.driver@example.com');
    const oldPassenger = await registerAgent(
      'qa.create.broken.old@example.com',
    );
    const newPassenger = await registerAgent(
      'qa.create.broken.new@example.com',
    );
    const trip = await createTripAs(driver.agent, { total_seats: 1 });

    const oldBooking = await createBooking({
      tripId: trip.id,
      passengerId: oldPassenger.user.id,
      seatsReserved: 1,
      expiresAt: pastExpiration(),
    });

    // Estado inconsistente a propósito: el viaje conserva su asiento
    // disponible aunque la reserva vencida también lo ocupa. Al barrer,
    // available_seats + 1 supera total_seats y el barrido lanza.
    const originalConsoleError = console.error;
    const loggedErrors = [];

    console.error = (...args) => {
      loggedErrors.push(args);
    };

    let response;

    try {
      response = await bookAs(newPassenger.agent, trip.id, 1);
    } finally {
      console.error = originalConsoleError;
    }

    assert.equal(response.status, 500);
    assert.deepEqual(response.body, { error: 'Error interno del servidor' });
    assert.equal(fetchCalls.length, 0);
    assert.ok(loggedErrors.length > 0);
    assert.ok(
      loggedErrors.some((args) =>
        args.some(
          (arg) =>
            typeof arg === 'string' && arg.includes('Invariante rota'),
        ),
      ),
    );
    assert.equal((await findBooking(oldBooking.id)).status, 'pending');
    assert.equal(await countBookings(trip.id), 1);
    assert.equal((await findTrip(trip.id)).available_seats, 1);
  });
});
