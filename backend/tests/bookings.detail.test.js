import './setup.js';
import assert from 'node:assert/strict';
import { after, afterEach, beforeEach, describe, it, mock } from 'node:test';
import request from 'supertest';
import { app } from '../src/app.js';
import { buildUser, newAgent } from './helpers/auth.js';
import {
  createBooking,
  findBooking,
  findTrip,
  futureExpiration,
  pastExpiration,
  setAvailableSeats,
} from './helpers/bookings.js';
import {
  closePool,
  pool,
  truncateBookingsTripsAndUsers,
} from './helpers/db.js';
import {
  signExpiredToken,
  signWithOtherSecret,
  VALID_UUID,
} from './helpers/tokens.js';
import { insertTrip } from './helpers/trips.js';

const BOOKING_NOT_FOUND = { error: 'Reserva no encontrada' };
const MISSING_BOOKING_ID = '22222222-2222-4222-8222-222222222222';
const PREFERENCE_ID = 'pref-detail-test-123';
const PAYMENT_URL = `https://www.mercadopago.com/mla/checkout/start?pref_id=${PREFERENCE_ID}`;

// Conjunto exacto de claves: un campo de más o de menos rompe el test.
const BOOKING_KEYS = [
  'id',
  'trip_id',
  'seats_reserved',
  'deposit_amount',
  'total_amount',
  'status',
  'expires_at',
  'is_expired',
  'created_at',
  'trip',
];

const TRIP_KEYS = [
  'origin_city',
  'destination_city',
  'departure_time',
  'price_per_seat',
  'status',
];

const FORBIDDEN_KEYS = [
  'payment_id',
  'preference_id',
  'passenger_id',
  'payment_url',
  'driver_id',
  'driver_name',
  'driver_email',
  'driver_phone',
  'email',
  'phone',
  'password_hash',
];

async function registerAgent(email, overrides = {}) {
  const agent = newAgent();
  const response = await agent
    .post('/api/auth/register')
    .send(buildUser({ email, ...overrides }));

  assert.equal(response.status, 201);

  return { agent, user: response.body.user };
}

function createTripFor(driverId, overrides = {}) {
  return insertTrip({ driverId, ...overrides });
}

// Por defecto la reserva queda pending vigente: los tests que necesitan otro
// estado o vencimiento lo pasan explícitamente.
function createBookingFor({ tripId, passengerId, ...overrides }) {
  return createBooking({
    tripId,
    passengerId,
    expiresAt: futureExpiration(),
    ...overrides,
  });
}

function getBookingAs(agent, bookingId) {
  return agent.get(`/api/bookings/${bookingId}`);
}

// Convierte "149.85" a 14985 para comparar montos sin flotantes.
function amountToCents(amount) {
  assert.match(amount, /^\d+\.\d{2}$/);
  const [pesos, cents] = amount.split('.');

  return Number(pesos) * 100 + Number(cents);
}

function installSuccessfulPreferenceFetch() {
  return mock.method(globalThis, 'fetch', async () =>
    new Response(
      JSON.stringify({ id: PREFERENCE_ID, init_point: PAYMENT_URL }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ),
  );
}

describe('GET /api/bookings/:id', () => {
  beforeEach(truncateBookingsTripsAndUsers);
  afterEach(() => mock.restoreAll());
  after(closePool);

  it('responde 401 sin cookie', async () => {
    const response = await request(app).get(`/api/bookings/${VALID_UUID}`);

    assert.equal(response.status, 401);
    assert.deepEqual(response.body, { error: 'No autenticado' });
  });

  it('responde 401 con un token vencido o firmado con otro secreto', async () => {
    const expired = await request(app)
      .get(`/api/bookings/${VALID_UUID}`)
      .set(
        'Cookie',
        `token=${signExpiredToken({
          id: VALID_UUID,
          email: 'qa.detail.expired@example.com',
        })}`,
      );

    assert.equal(expired.status, 401);
    assert.deepEqual(expired.body, { error: 'Sesión expirada' });

    const foreign = await request(app)
      .get(`/api/bookings/${VALID_UUID}`)
      .set(
        'Cookie',
        `token=${signWithOtherSecret({
          id: VALID_UUID,
          email: 'qa.detail.foreign-secret@example.com',
        })}`,
      );

    assert.equal(foreign.status, 401);
    assert.deepEqual(foreign.body, { error: 'No autenticado' });
  });

  it('devuelve la reserva propia con exactamente los campos públicos', async () => {
    const driver = await registerAgent('qa.detail.own.driver@example.com');
    const passenger = await registerAgent(
      'qa.detail.own.passenger@example.com',
    );
    const trip = await createTripFor(driver.user.id, {
      totalSeats: 3,
      pricePerSeat: 1500,
      originCity: 'Rosario',
      destinationCity: 'Córdoba',
    });
    const booking = await createBookingFor({
      tripId: trip.id,
      passengerId: passenger.user.id,
      seatsReserved: 2,
      depositAmount: '450.00',
    });

    const response = await getBookingAs(passenger.agent, booking.id);

    assert.equal(response.status, 200);
    assert.deepEqual(Object.keys(response.body), ['booking']);

    const detail = response.body.booking;

    assert.deepEqual(Object.keys(detail).sort(), BOOKING_KEYS.slice().sort());
    assert.deepEqual(
      Object.keys(detail.trip).sort(),
      TRIP_KEYS.slice().sort(),
    );

    assert.equal(detail.id, booking.id);
    assert.equal(detail.trip_id, trip.id);
    assert.equal(detail.seats_reserved, 2);
    assert.equal(detail.deposit_amount, '450.00');
    assert.equal(detail.total_amount, '3000.00');
    assert.equal(detail.status, 'pending');
    assert.equal(detail.is_expired, false);
    assert.equal(detail.expires_at, booking.expires_at.toISOString());

    const { rows } = await pool.query(
      'SELECT created_at FROM bookings WHERE id = $1',
      [booking.id],
    );

    assert.equal(detail.created_at, rows[0].created_at.toISOString());

    assert.equal(detail.trip.origin_city, 'Rosario');
    assert.equal(detail.trip.destination_city, 'Córdoba');
    assert.equal(
      detail.trip.departure_time,
      trip.departure_time.toISOString(),
    );
    assert.equal(detail.trip.price_per_seat, '1500.00');
    assert.equal(detail.trip.status, 'scheduled');
  });

  it('no expone ids de pago, de pasajero ni datos del conductor', async () => {
    const driver = await registerAgent(
      'qa.detail.sensitive.driver.qx71@example.com',
      {
        name: 'Conductora-Distintiva-QX71',
        phone: '11000007171',
      },
    );
    const passenger = await registerAgent(
      'qa.detail.sensitive.passenger.qx82@example.com',
      {
        name: 'Pasajero-Distintivo-QX82',
        phone: '11000008282',
      },
    );
    const trip = await createTripFor(driver.user.id, {
      totalSeats: 3,
      pricePerSeat: 1500,
      originCity: 'Origen Neutro',
      destinationCity: 'Destino Neutro',
    });
    const paymentId = 'payment-id-QX93-secreto';
    const preferenceId = 'preference-id-QX94-secreto';
    const booking = await createBookingFor({
      tripId: trip.id,
      passengerId: passenger.user.id,
      status: 'confirmed',
      paymentId,
      depositAmount: '225.00',
    });

    await pool.query(
      'UPDATE bookings SET preference_id = $1 WHERE id = $2',
      [preferenceId, booking.id],
    );

    const response = await getBookingAs(passenger.agent, booking.id);

    assert.equal(response.status, 200);

    const detail = response.body.booking;

    for (const key of FORBIDDEN_KEYS) {
      assert.equal(key in detail, false, `la reserva no debe incluir ${key}`);
      assert.equal(
        key in detail.trip,
        false,
        `el viaje no debe incluir ${key}`,
      );
    }

    const sensitiveValues = [
      paymentId,
      preferenceId,
      passenger.user.id,
      passenger.user.email,
      passenger.user.phone,
      passenger.user.name,
      driver.user.id,
      driver.user.email,
      driver.user.phone,
      driver.user.name,
    ];

    for (const [index, value] of sensitiveValues.entries()) {
      // Sin esto, un campo ausente en la respuesta del registro se buscaría
      // como "undefined" y el test pasaría sin comprobar nada.
      assert.equal(
        typeof value,
        'string',
        `el dato sensible ${index + 1} debe ser un string`,
      );
      assert.ok(
        value.length > 0,
        `el dato sensible ${index + 1} no debe estar vacío`,
      );
      assert.equal(
        response.text.includes(value),
        false,
        `el texto crudo no debe incluir el dato sensible ${index + 1}`,
      );
    }
  });

  it('responde 404 con el mismo cuerpo para una reserva ajena y una inexistente', async () => {
    const driver = await registerAgent('qa.detail.foreign.driver@example.com');
    const owner = await registerAgent('qa.detail.foreign.owner@example.com');
    const intruder = await registerAgent(
      'qa.detail.foreign.intruder@example.com',
    );
    const trip = await createTripFor(driver.user.id);
    const booking = await createBookingFor({
      tripId: trip.id,
      passengerId: owner.user.id,
    });

    const foreign = await getBookingAs(intruder.agent, booking.id);
    const missing = await getBookingAs(intruder.agent, MISSING_BOOKING_ID);

    assert.equal(foreign.status, 404);
    assert.equal(missing.status, 404);
    assert.deepEqual(foreign.body, BOOKING_NOT_FOUND);
    assert.deepEqual(foreign.body, missing.body);
  });

  it('responde 404 con un UUID válido inexistente', async () => {
    const passenger = await registerAgent(
      'qa.detail.missing.passenger@example.com',
    );

    const response = await getBookingAs(
      passenger.agent,
      MISSING_BOOKING_ID,
    );

    assert.equal(response.status, 404);
    assert.deepEqual(response.body, BOOKING_NOT_FOUND);
  });

  it('responde 404 con un id que no es UUID sin consultar la base', async () => {
    const passenger = await registerAgent(
      'qa.detail.nonuuid.passenger@example.com',
    );

    // El spy se instala recién acá: los helpers de preparación usan el pool.
    const queryMock = mock.method(pool, 'query', async () => {
      throw new Error('pool.query no debe usarse con un id que no es UUID');
    });
    let response;
    let calls;

    try {
      response = await getBookingAs(passenger.agent, 'no-es-un-uuid');
      calls = queryMock.mock.callCount();
    } finally {
      queryMock.mock.restore();
    }

    assert.equal(calls, 0, 'no debe consultar la base');
    assert.equal(response.status, 404);
    assert.deepEqual(response.body, BOOKING_NOT_FOUND);
  });

  it('responde 401 sin cookie aunque el id no sea UUID', async () => {
    const response = await request(app).get('/api/bookings/no-es-un-uuid');

    assert.equal(response.status, 401);
    assert.deepEqual(response.body, { error: 'No autenticado' });
  });

  it('devuelve los montos como strings de dos decimales, calculados sin flotantes', async () => {
    const driver = await registerAgent('qa.detail.amounts.driver@example.com');
    const passenger = await registerAgent(
      'qa.detail.amounts.passenger@example.com',
    );
    const trip = await createTripFor(driver.user.id, {
      totalSeats: 4,
      pricePerSeat: 1499,
    });
    const booking = await createBookingFor({
      tripId: trip.id,
      passengerId: passenger.user.id,
      seatsReserved: 3,
      depositAmount: '674.55',
    });

    const response = await getBookingAs(passenger.agent, booking.id);

    assert.equal(response.status, 200);

    const detail = response.body.booking;

    assert.match(detail.deposit_amount, /^\d+\.\d{2}$/);
    assert.match(detail.total_amount, /^\d+\.\d{2}$/);
    assert.match(detail.trip.price_per_seat, /^\d+\.\d{2}$/);

    assert.equal(detail.deposit_amount, '674.55');
    assert.equal(detail.total_amount, '4497.00');
    assert.equal(detail.trip.price_per_seat, '1499.00');

    const totalCents = amountToCents(detail.total_amount);
    const depositCents = amountToCents(detail.deposit_amount);

    assert.equal(totalCents, 1499 * 3 * 100);
    assert.equal(depositCents, (totalCents * 15) / 100);
    assert.ok(Number.isInteger(depositCents));
  });

  it('devuelve total_amount como string y no como objeto vacío ni Promise', async () => {
    const driver = await registerAgent('qa.detail.type.driver@example.com');
    const passenger = await registerAgent(
      'qa.detail.type.passenger@example.com',
    );
    const trip = await createTripFor(driver.user.id, {
      totalSeats: 2,
      pricePerSeat: 1500,
    });
    const booking = await createBookingFor({
      tripId: trip.id,
      passengerId: passenger.user.id,
      depositAmount: '225.00',
    });

    const response = await getBookingAs(passenger.agent, booking.id);
    const { total_amount: totalAmount } = response.body.booking;

    // Si calculateTotalAmount se volviera async, Express serializaría {}.
    assert.equal(typeof totalAmount, 'string');
    assert.equal(totalAmount instanceof Promise, false);
    assert.equal(totalAmount, '1500.00');
  });

  const EXPIRATION_CASES = [
    {
      name: 'pending vigente',
      status: 'pending',
      expiresAt: futureExpiration,
      expected: false,
    },
    {
      name: 'pending vencida',
      status: 'pending',
      expiresAt: pastExpiration,
      expected: true,
    },
    {
      name: 'confirmed vencida',
      status: 'confirmed',
      expiresAt: pastExpiration,
      expected: false,
      paymentId: 'pay-detail-confirmed-1',
    },
    {
      name: 'expired vencida',
      status: 'expired',
      expiresAt: pastExpiration,
      expected: false,
    },
    {
      name: 'cancelled_by_passenger vencida',
      status: 'cancelled_by_passenger',
      expiresAt: pastExpiration,
      expected: false,
    },
  ];

  for (const [index, expirationCase] of EXPIRATION_CASES.entries()) {
    it(`informa is_expired=${expirationCase.expected} con una reserva ${expirationCase.name}`, async () => {
      const driver = await registerAgent(
        `qa.detail.expiration.${index}.driver@example.com`,
      );
      const passenger = await registerAgent(
        `qa.detail.expiration.${index}.passenger@example.com`,
      );
      const trip = await createTripFor(driver.user.id, {
        totalSeats: 3,
        pricePerSeat: 1500,
      });
      const booking = await createBookingFor({
        tripId: trip.id,
        passengerId: passenger.user.id,
        status: expirationCase.status,
        expiresAt: expirationCase.expiresAt(),
        paymentId: expirationCase.paymentId ?? null,
        depositAmount: '225.00',
      });

      const response = await getBookingAs(passenger.agent, booking.id);

      assert.equal(response.status, 200);

      const detail = response.body.booking;

      assert.equal(detail.is_expired, expirationCase.expected);
      assert.equal(detail.status, expirationCase.status);
    });
  }

  it('no barre la reserva vencida ni libera sus asientos', async () => {
    const driver = await registerAgent('qa.detail.sweep.driver@example.com');
    const passenger = await registerAgent(
      'qa.detail.sweep.passenger@example.com',
    );
    const trip = await createTripFor(driver.user.id, { totalSeats: 3 });
    const booking = await createBookingFor({
      tripId: trip.id,
      passengerId: passenger.user.id,
      expiresAt: pastExpiration(),
    });

    await setAvailableSeats(trip.id, 2);

    const response = await getBookingAs(passenger.agent, booking.id);

    assert.equal(response.status, 200);
    assert.equal(response.body.booking.is_expired, true);
    assert.equal((await findBooking(booking.id)).status, 'pending');
    assert.equal((await findTrip(trip.id)).available_seats, 2);
  });

  it('no escribe en bookings ni en trips', async () => {
    const driver = await registerAgent('qa.detail.writes.driver@example.com');
    const passenger = await registerAgent(
      'qa.detail.writes.passenger@example.com',
    );
    const trip = await createTripFor(driver.user.id, { totalSeats: 3 });
    const booking = await createBookingFor({
      tripId: trip.id,
      passengerId: passenger.user.id,
      expiresAt: pastExpiration(),
    });

    await setAvailableSeats(trip.id, 2);

    const bookingBefore = (
      await pool.query('SELECT * FROM bookings WHERE id = $1', [booking.id])
    ).rows[0];
    const tripBefore = (
      await pool.query('SELECT * FROM trips WHERE id = $1', [trip.id])
    ).rows[0];

    const response = await getBookingAs(passenger.agent, booking.id);

    assert.equal(response.status, 200);

    const bookingAfter = (
      await pool.query('SELECT * FROM bookings WHERE id = $1', [booking.id])
    ).rows[0];
    const tripAfter = (
      await pool.query('SELECT * FROM trips WHERE id = $1', [trip.id])
    ).rows[0];

    assert.deepEqual(bookingAfter, bookingBefore);
    assert.deepEqual(tripAfter, tripBefore);
  });

  it('hace una única consulta de lectura, sin transacción ni escrituras', async () => {
    const driver = await registerAgent('qa.detail.reads.driver@example.com');
    const passenger = await registerAgent(
      'qa.detail.reads.passenger@example.com',
    );
    const trip = await createTripFor(driver.user.id, { totalSeats: 3 });
    const booking = await createBookingFor({
      tripId: trip.id,
      passengerId: passenger.user.id,
    });

    // Los spies se instalan después del armado: los helpers usan el pool.
    // pool.connect se captura antes para que pool.query pueda obtener un
    // cliente real sin que el contador lo interprete como una transacción.
    const originalConnect = pool.connect.bind(pool);
    const statements = [];

    const connectMock = mock.method(pool, 'connect', originalConnect);
    const queryMock = mock.method(pool, 'query', async (text, values) => {
      statements.push(typeof text === 'string' ? text : text.text);

      const client = await originalConnect();

      try {
        return await client.query(text, values);
      } finally {
        client.release();
      }
    });
    let response;

    try {
      response = await getBookingAs(passenger.agent, booking.id);

      assert.equal(response.status, 200);
      assert.equal(
        queryMock.mock.callCount(),
        1,
        'debe hacer exactamente una consulta',
      );
      assert.equal(
        connectMock.mock.callCount(),
        0,
        'no debe abrir transacciones',
      );
    } finally {
      queryMock.mock.restore();
      connectMock.mock.restore();
    }

    const normalizedSql = statements[0].replace(/\s+/g, ' ').toUpperCase();

    for (const keyword of ['BEGIN', 'UPDATE', 'INSERT', 'DELETE', 'FOR UPDATE']) {
      assert.equal(
        normalizedSql.includes(keyword),
        false,
        `el SQL no debe incluir ${keyword}`,
      );
    }
  });

  for (const tripStatus of ['cancelled', 'completed']) {
    it(`informa el status del viaje ${tripStatus} tal cual está en la base`, async () => {
      const driver = await registerAgent(
        `qa.detail.trip-status.${tripStatus}.driver@example.com`,
      );
      const passenger = await registerAgent(
        `qa.detail.trip-status.${tripStatus}.passenger@example.com`,
      );
      const trip = await createTripFor(driver.user.id, {
        totalSeats: 3,
        status: tripStatus,
      });
      const booking = await createBookingFor({
        tripId: trip.id,
        passengerId: passenger.user.id,
      });

      const response = await getBookingAs(passenger.agent, booking.id);

      assert.equal(response.status, 200);
      assert.equal(response.body.booking.trip.status, tripStatus);
    });
  }

  it('permite consultar una reserva recién creada con POST y conserva la seña', async () => {
    const driver = await registerAgent('qa.detail.post.driver@example.com');
    const passenger = await registerAgent(
      'qa.detail.post.passenger@example.com',
    );
    const trip = await createTripFor(driver.user.id, {
      totalSeats: 3,
      pricePerSeat: 1500,
    });

    const fetchMock = installSuccessfulPreferenceFetch();
    let created;

    try {
      const postResponse = await passenger.agent
        .post('/api/bookings')
        .send({ trip_id: trip.id, seats_reserved: 2 });

      assert.equal(postResponse.status, 201);
      created = postResponse.body.booking;
    } finally {
      fetchMock.mock.restore();
    }

    const response = await getBookingAs(passenger.agent, created.id);

    assert.equal(response.status, 200);

    const detail = response.body.booking;

    assert.equal(detail.deposit_amount, created.deposit_amount);
    assert.equal(detail.deposit_amount, '450.00');
    assert.equal(detail.total_amount, '3000.00');
    assert.equal('payment_url' in response.body, false);
    assert.equal(response.text.includes(PREFERENCE_ID), false);
  });
});
