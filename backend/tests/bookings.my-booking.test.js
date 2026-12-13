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

const TRIP_NOT_FOUND = { error: 'Viaje no encontrado' };
const NO_ACTIVE_BOOKING = { booking: null };
const MISSING_TRIP_ID = '33333333-3333-4333-8333-333333333333';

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

function getMyBookingAs(agent, tripId) {
  return agent.get(`/api/trips/${tripId}/my-booking`);
}

// Convierte "149.85" a 14985 para comparar montos sin flotantes.
function amountToCents(amount) {
  assert.match(amount, /^\d+\.\d{2}$/);
  const [pesos, cents] = amount.split('.');

  return Number(pesos) * 100 + Number(cents);
}

// Un valor ausente en la respuesta del registro se buscaría como "undefined" y
// el test pasaría sin comprobar nada: primero se exige un string no vacío.
function assertValuesAbsentFromText(response, values) {
  for (const [index, value] of values.entries()) {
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
}

describe('GET /api/trips/:id/my-booking', () => {
  beforeEach(truncateBookingsTripsAndUsers);
  afterEach(() => mock.restoreAll());
  after(closePool);

  describe('acceso y validación', () => {
    it('responde 401 sin cookie', async () => {
      const response = await request(app).get(
        `/api/trips/${VALID_UUID}/my-booking`,
      );

      assert.equal(response.status, 401);
      assert.deepEqual(response.body, { error: 'No autenticado' });
    });

    it('responde 401 con un token vencido o firmado con otro secreto', async () => {
      const expired = await request(app)
        .get(`/api/trips/${VALID_UUID}/my-booking`)
        .set(
          'Cookie',
          `token=${signExpiredToken({
            id: VALID_UUID,
            email: 'qa.my-booking.expired@example.com',
          })}`,
        );

      assert.equal(expired.status, 401);
      assert.deepEqual(expired.body, { error: 'Sesión expirada' });

      const foreign = await request(app)
        .get(`/api/trips/${VALID_UUID}/my-booking`)
        .set(
          'Cookie',
          `token=${signWithOtherSecret({
            id: VALID_UUID,
            email: 'qa.my-booking.foreign-secret@example.com',
          })}`,
        );

      assert.equal(foreign.status, 401);
      assert.deepEqual(foreign.body, { error: 'No autenticado' });
    });

    it('responde 401 sin cookie aunque el id no sea UUID', async () => {
      const response = await request(app).get(
        '/api/trips/no-es-un-uuid/my-booking',
      );

      assert.equal(response.status, 401);
      assert.deepEqual(response.body, { error: 'No autenticado' });
    });

    it('responde 404 con un id que no es UUID sin consultar la base', async () => {
      const passenger = await registerAgent(
        'qa.my-booking.nonuuid.passenger@example.com',
      );

      // El spy se instala recién acá: los helpers de preparación usan el pool.
      const queryMock = mock.method(pool, 'query', async () => {
        throw new Error('pool.query no debe usarse con un id que no es UUID');
      });
      let response;
      let calls;

      try {
        response = await getMyBookingAs(passenger.agent, 'no-es-un-uuid');
        calls = queryMock.mock.callCount();
      } finally {
        queryMock.mock.restore();
      }

      assert.equal(calls, 0, 'no debe consultar la base');
      assert.equal(response.status, 404);
      assert.deepEqual(response.body, TRIP_NOT_FOUND);
    });

    it('responde 404 con un UUID válido inexistente', async () => {
      const passenger = await registerAgent(
        'qa.my-booking.missing.passenger@example.com',
      );

      const response = await getMyBookingAs(
        passenger.agent,
        MISSING_TRIP_ID,
      );

      assert.equal(response.status, 404);
      assert.deepEqual(response.body, TRIP_NOT_FOUND);
    });
  });

  describe('sin reserva activa', () => {
    it('responde 200 con booking null cuando el pasajero no tiene reservas', async () => {
      const driver = await registerAgent(
        'qa.my-booking.empty.driver@example.com',
      );
      const passenger = await registerAgent(
        'qa.my-booking.empty.passenger@example.com',
      );
      const trip = await createTripFor(driver.user.id);

      const response = await getMyBookingAs(passenger.agent, trip.id);

      assert.equal(response.status, 200);
      assert.deepEqual(response.body, NO_ACTIVE_BOOKING);
    });

    it('responde 200 con booking null para el conductor del viaje', async () => {
      const driver = await registerAgent(
        'qa.my-booking.driver.driver@example.com',
      );
      const trip = await createTripFor(driver.user.id);

      const response = await getMyBookingAs(driver.agent, trip.id);

      assert.equal(response.status, 200);
      assert.deepEqual(response.body, NO_ACTIVE_BOOKING);
    });

    for (const status of ['expired', 'cancelled_by_passenger']) {
      it(`responde 200 con booking null si la única reserva está ${status}`, async () => {
        const driver = await registerAgent(
          `qa.my-booking.${status}.driver@example.com`,
        );
        const passenger = await registerAgent(
          `qa.my-booking.${status}.passenger@example.com`,
        );
        const trip = await createTripFor(driver.user.id, { totalSeats: 3 });
        await createBookingFor({
          tripId: trip.id,
          passengerId: passenger.user.id,
          status,
          expiresAt: pastExpiration(),
        });
        // Consistente con un POST real: la reserva no activa no ocupa asientos.
        await setAvailableSeats(trip.id, 3);

        const response = await getMyBookingAs(passenger.agent, trip.id);

        assert.equal(response.status, 200);
        assert.deepEqual(response.body, NO_ACTIVE_BOOKING);
      });
    }

    it('responde 200 con booking null cuando la reserva activa es de otro pasajero', async () => {
      const driver = await registerAgent(
        'qa.my-booking.isolation.driver@example.com',
      );
      const other = await registerAgent(
        'qa.my-booking.isolation.other.qx51@example.com',
        {
          name: 'Otro-Pasajero-QX51',
          phone: '11000005151',
        },
      );
      const passenger = await registerAgent(
        'qa.my-booking.isolation.passenger@example.com',
      );
      const trip = await createTripFor(driver.user.id, { totalSeats: 3 });
      const otherBooking = await createBookingFor({
        tripId: trip.id,
        passengerId: other.user.id,
        seatsReserved: 2,
      });
      await setAvailableSeats(trip.id, 1);

      const response = await getMyBookingAs(passenger.agent, trip.id);

      assert.equal(response.status, 200);
      assert.deepEqual(response.body, NO_ACTIVE_BOOKING);
      assertValuesAbsentFromText(response, [
        otherBooking.id,
        other.user.id,
        other.user.email,
        other.user.name,
        other.user.phone,
      ]);
    });

    it('responde 200 con booking null cuando la reserva activa es de otro viaje', async () => {
      const driver = await registerAgent(
        'qa.my-booking.other-trip.driver@example.com',
      );
      const passenger = await registerAgent(
        'qa.my-booking.other-trip.passenger@example.com',
      );
      const bookedTrip = await createTripFor(driver.user.id, {
        totalSeats: 3,
      });
      const otherTrip = await createTripFor(driver.user.id, {
        totalSeats: 3,
        originCity: 'Mendoza',
        destinationCity: 'Salta',
      });
      const booking = await createBookingFor({
        tripId: bookedTrip.id,
        passengerId: passenger.user.id,
      });
      await setAvailableSeats(bookedTrip.id, 2);

      const response = await getMyBookingAs(passenger.agent, otherTrip.id);

      assert.equal(response.status, 200);
      assert.deepEqual(response.body, NO_ACTIVE_BOOKING);

      // Control positivo: la misma reserva sí aparece en su propio viaje.
      const ownTrip = await getMyBookingAs(passenger.agent, bookedTrip.id);

      assert.equal(ownTrip.status, 200);
      assert.equal(ownTrip.body.booking.id, booking.id);
    });
  });

  describe('con reserva activa', () => {
    it('devuelve la reserva pending vigente con exactamente los campos públicos', async () => {
      const driver = await registerAgent(
        'qa.my-booking.pending.driver@example.com',
      );
      const passenger = await registerAgent(
        'qa.my-booking.pending.passenger@example.com',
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
      // Consistente con un POST real: 3 asientos totales, 2 reservados.
      await setAvailableSeats(trip.id, 1);

      const response = await getMyBookingAs(passenger.agent, trip.id);

      assert.equal(response.status, 200);
      assert.deepEqual(Object.keys(response.body), ['booking']);

      const detail = response.body.booking;

      assert.deepEqual(Object.keys(detail).sort(), BOOKING_KEYS.slice().sort());
      assert.deepEqual(
        Object.keys(detail.trip).sort(),
        TRIP_KEYS.slice().sort(),
      );
      assert.equal(
        'has_active_booking' in detail,
        false,
        'no debe exponer columnas internas',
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

      assert.match(detail.deposit_amount, /^\d+\.\d{2}$/);
      assert.match(detail.total_amount, /^\d+\.\d{2}$/);
      assert.match(detail.trip.price_per_seat, /^\d+\.\d{2}$/);

      const totalCents = amountToCents(detail.total_amount);
      const depositCents = amountToCents(detail.deposit_amount);

      assert.equal(totalCents, 1500 * 2 * 100);
      assert.equal(depositCents, (totalCents * 15) / 100);
      assert.ok(Number.isInteger(depositCents));
    });

    it('no expone ids de pago, de pasajero ni datos del conductor', async () => {
      const driver = await registerAgent(
        'qa.my-booking.sensitive.driver.qx61@example.com',
        {
          name: 'Conductora-Distintiva-QX61',
          phone: '11000006161',
        },
      );
      const passenger = await registerAgent(
        'qa.my-booking.sensitive.passenger.qx72@example.com',
        {
          name: 'Pasajero-Distintivo-QX72',
          phone: '11000007272',
        },
      );
      const trip = await createTripFor(driver.user.id, {
        totalSeats: 3,
        pricePerSeat: 1500,
      });
      const paymentId = 'payment-id-QX83-secreto';
      const preferenceId = 'preference-id-QX84-secreto';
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
      // Consistente con un POST real: 3 asientos totales, 1 reservado.
      await setAvailableSeats(trip.id, 2);

      const response = await getMyBookingAs(passenger.agent, trip.id);

      assert.equal(response.status, 200);

      const detail = response.body.booking;

      assert.equal(detail.status, 'confirmed');
      assert.equal(detail.is_expired, false);

      for (const key of FORBIDDEN_KEYS) {
        assert.equal(key in detail, false, `la reserva no debe incluir ${key}`);
        assert.equal(
          key in detail.trip,
          false,
          `el viaje no debe incluir ${key}`,
        );
      }

      assert.equal(
        'payment_url' in response.body,
        false,
        'la respuesta no debe incluir payment_url',
      );

      assertValuesAbsentFromText(response, [
        paymentId,
        preferenceId,
        passenger.user.id,
        passenger.user.email,
        passenger.user.name,
        passenger.user.phone,
        driver.user.id,
        driver.user.email,
        driver.user.name,
        driver.user.phone,
      ]);
    });

    it('devuelve una pending vencida sin barrer con is_expired true', async () => {
      const driver = await registerAgent(
        'qa.my-booking.expired.driver@example.com',
      );
      const passenger = await registerAgent(
        'qa.my-booking.expired.passenger@example.com',
      );
      const trip = await createTripFor(driver.user.id, { totalSeats: 3 });
      const booking = await createBookingFor({
        tripId: trip.id,
        passengerId: passenger.user.id,
        seatsReserved: 2,
        expiresAt: pastExpiration(),
      });
      // Consistente con un POST real: 3 asientos totales, 2 reservados.
      await setAvailableSeats(trip.id, 1);

      const response = await getMyBookingAs(passenger.agent, trip.id);

      assert.equal(response.status, 200);
      assert.equal(response.body.booking.status, 'pending');
      assert.equal(response.body.booking.is_expired, true);
      assert.equal((await findBooking(booking.id)).status, 'pending');
      assert.equal((await findTrip(trip.id)).available_seats, 1);
    });

    it('devuelve la reserva confirmed vencida con is_expired false', async () => {
      const driver = await registerAgent(
        'qa.my-booking.confirmed-expired.driver@example.com',
      );
      const passenger = await registerAgent(
        'qa.my-booking.confirmed-expired.passenger@example.com',
      );
      const trip = await createTripFor(driver.user.id, { totalSeats: 3 });
      const booking = await createBookingFor({
        tripId: trip.id,
        passengerId: passenger.user.id,
        status: 'confirmed',
        paymentId: 'payment-id-QX95-confirmado',
        expiresAt: pastExpiration(),
      });
      // Consistente con un POST real: 3 asientos totales, 1 reservado.
      await setAvailableSeats(trip.id, 2);

      const response = await getMyBookingAs(passenger.agent, trip.id);

      assert.equal(response.status, 200);
      assert.equal(response.body.booking.id, booking.id);
      assert.equal(response.body.booking.status, 'confirmed');
      assert.equal(response.body.booking.is_expired, false);
      assert.equal(
        response.body.booking.expires_at,
        booking.expires_at.toISOString(),
      );
    });

    it('devuelve la reserva activa aunque el pasajero tenga una expired en el viaje', async () => {
      const driver = await registerAgent(
        'qa.my-booking.mixed.driver@example.com',
      );
      const passenger = await registerAgent(
        'qa.my-booking.mixed.passenger@example.com',
      );
      const trip = await createTripFor(driver.user.id, {
        totalSeats: 3,
        pricePerSeat: 1500,
      });
      const expiredBooking = await createBookingFor({
        tripId: trip.id,
        passengerId: passenger.user.id,
        status: 'expired',
        seatsReserved: 1,
        expiresAt: pastExpiration(),
        depositAmount: '225.00',
      });
      const activeBooking = await createBookingFor({
        tripId: trip.id,
        passengerId: passenger.user.id,
        seatsReserved: 2,
        depositAmount: '450.00',
      });
      // La expired ya liberó su asiento: solo la activa ocupa asientos.
      await setAvailableSeats(trip.id, 1);

      const response = await getMyBookingAs(passenger.agent, trip.id);

      assert.equal(response.status, 200);
      assert.equal(response.body.booking.id, activeBooking.id);
      assert.notEqual(response.body.booking.id, expiredBooking.id);
      assert.equal(response.body.booking.status, 'pending');
      assert.equal(response.body.booking.is_expired, false);
    });

    for (const tripStatus of ['cancelled', 'completed']) {
      it(`devuelve la reserva y el status del viaje ${tripStatus} tal cual`, async () => {
        const driver = await registerAgent(
          `qa.my-booking.trip-status.${tripStatus}.driver@example.com`,
        );
        const passenger = await registerAgent(
          `qa.my-booking.trip-status.${tripStatus}.passenger@example.com`,
        );
        const trip = await createTripFor(driver.user.id, {
          totalSeats: 3,
          status: tripStatus,
        });
        const booking = await createBookingFor({
          tripId: trip.id,
          passengerId: passenger.user.id,
        });
        // Consistente con un POST real: 3 asientos totales, 1 reservado.
        await setAvailableSeats(trip.id, 2);

        const response = await getMyBookingAs(passenger.agent, trip.id);

        assert.equal(response.status, 200);
        assert.equal(response.body.booking.id, booking.id);
        assert.equal(response.body.booking.trip.status, tripStatus);
      });
    }
  });

  describe('consistencia y lectura pura', () => {
    it('devuelve exactamente el mismo body que GET /api/bookings/:id', async () => {
      const driver = await registerAgent(
        'qa.my-booking.same-body.driver@example.com',
      );
      const passenger = await registerAgent(
        'qa.my-booking.same-body.passenger@example.com',
      );
      const trip = await createTripFor(driver.user.id, {
        totalSeats: 3,
        pricePerSeat: 1500,
      });
      const booking = await createBookingFor({
        tripId: trip.id,
        passengerId: passenger.user.id,
        seatsReserved: 2,
        depositAmount: '450.00',
      });
      await setAvailableSeats(trip.id, 1);

      const detailResponse = await passenger.agent.get(
        `/api/bookings/${booking.id}`,
      );
      const mineResponse = await getMyBookingAs(passenger.agent, trip.id);

      assert.equal(detailResponse.status, 200);
      assert.equal(mineResponse.status, 200);
      assert.deepEqual(mineResponse.body, detailResponse.body);
    });

    it('hace una única consulta de lectura, sin transacción ni escrituras', async () => {
      const driver = await registerAgent(
        'qa.my-booking.pure.driver@example.com',
      );
      const passenger = await registerAgent(
        'qa.my-booking.pure.passenger@example.com',
      );
      const trip = await createTripFor(driver.user.id, { totalSeats: 3 });
      const booking = await createBookingFor({
        tripId: trip.id,
        passengerId: passenger.user.id,
        seatsReserved: 2,
        expiresAt: pastExpiration(),
      });
      // Consistente con un POST real: 3 asientos totales, 2 reservados.
      await setAvailableSeats(trip.id, 1);

      const bookingBefore = (
        await pool.query('SELECT * FROM bookings WHERE id = $1', [booking.id])
      ).rows[0];
      const tripBefore = (
        await pool.query('SELECT * FROM trips WHERE id = $1', [trip.id])
      ).rows[0];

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
        response = await getMyBookingAs(passenger.agent, trip.id);

        assert.equal(response.status, 200);
        assert.equal(response.body.booking.is_expired, true);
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

      for (const keyword of [
        'BEGIN',
        'UPDATE',
        'INSERT',
        'DELETE',
        'FOR UPDATE',
      ]) {
        assert.equal(
          normalizedSql.includes(keyword),
          false,
          `el SQL no debe incluir ${keyword}`,
        );
      }

      const bookingAfter = (
        await pool.query('SELECT * FROM bookings WHERE id = $1', [booking.id])
      ).rows[0];
      const tripAfter = (
        await pool.query('SELECT * FROM trips WHERE id = $1', [trip.id])
      ).rows[0];

      assert.deepEqual(bookingAfter, bookingBefore);
      assert.deepEqual(tripAfter, tripBefore);
    });

    it('no barre la pending vencida: después de GET /api/trips/:id ya no hay reserva', async () => {
      const driver = await registerAgent(
        'qa.my-booking.sweep.driver@example.com',
      );
      const passenger = await registerAgent(
        'qa.my-booking.sweep.passenger@example.com',
      );
      const trip = await createTripFor(driver.user.id, { totalSeats: 2 });
      const booking = await createBookingFor({
        tripId: trip.id,
        passengerId: passenger.user.id,
        seatsReserved: 2,
        expiresAt: pastExpiration(),
      });
      // Consistente con un POST real: 2 asientos totales, 2 reservados.
      await setAvailableSeats(trip.id, 0);

      const beforeSweep = await getMyBookingAs(passenger.agent, trip.id);

      assert.equal(beforeSweep.status, 200);
      assert.equal(beforeSweep.body.booking.status, 'pending');
      assert.equal(beforeSweep.body.booking.is_expired, true);

      const tripDetail = await request(app).get(`/api/trips/${trip.id}`);

      assert.equal(tripDetail.status, 200);
      assert.equal((await findBooking(booking.id)).status, 'expired');
      assert.equal((await findTrip(trip.id)).available_seats, 2);

      const afterSweep = await getMyBookingAs(passenger.agent, trip.id);

      assert.equal(afterSweep.status, 200);
      assert.deepEqual(afterSweep.body, NO_ACTIVE_BOOKING);
    });
  });
});
