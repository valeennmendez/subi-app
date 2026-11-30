import './setup.js';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, beforeEach, describe, it } from 'node:test';
import request from 'supertest';
import { app } from '../src/app.js';
import { withTransaction } from '../src/config/db.js';
import {
  releaseExpiredBookings,
  releaseExpiredBookingsSafely,
} from '../src/services/booking.service.js';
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
import { buildFutureTrip } from './helpers/trips.js';

async function registerUser(email) {
  const response = await request(app)
    .post('/api/auth/register')
    .send(buildUser({ email }));

  assert.equal(response.status, 201);

  return response.body.user;
}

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

// La función estricta exige un cliente ya en transacción.
function runStrictSweep({ tripIds = null } = {}) {
  return withTransaction((client) =>
    releaseExpiredBookings(client, { tripIds }),
  );
}

describe('barrido de reservas vencidas', () => {
  beforeEach(truncateBookingsTripsAndUsers);
  after(closePool);

  it('pasa a expired una pending vencida y devuelve el asiento', async () => {
    const driver = await registerAgent('qa.sweep.driver1@example.com');
    const passenger = await registerUser('qa.sweep.passenger1@example.com');
    const trip = await createTripAs(driver.agent, { total_seats: 3 });

    await setAvailableSeats(trip.id, 2);

    const booking = await createBooking({
      tripId: trip.id,
      passengerId: passenger.id,
      seatsReserved: 1,
      expiresAt: pastExpiration(),
    });

    const result = await runStrictSweep({ tripIds: [trip.id] });
    const storedBooking = await findBooking(booking.id);
    const storedTrip = await findTrip(trip.id);

    assert.deepEqual(result, { releasedBookings: 1 });
    assert.equal(storedBooking.status, 'expired');
    assert.equal(storedTrip.available_seats, 3);
  });

  it('no toca una pending vigente, una confirmed ni una cancelled con expires_at pasado', async () => {
    const driver = await registerAgent('qa.sweep.driver2@example.com');
    const pendingPassenger = await registerUser(
      'qa.sweep.passenger2a@example.com',
    );
    const confirmedPassenger = await registerUser(
      'qa.sweep.passenger2b@example.com',
    );
    const cancelledPassenger = await registerUser(
      'qa.sweep.passenger2c@example.com',
    );
    const trip = await createTripAs(driver.agent, { total_seats: 4 });

    await setAvailableSeats(trip.id, 1);

    const pendingBooking = await createBooking({
      tripId: trip.id,
      passengerId: pendingPassenger.id,
      seatsReserved: 1,
      status: 'pending',
      expiresAt: futureExpiration(),
    });
    const confirmedBooking = await createBooking({
      tripId: trip.id,
      passengerId: confirmedPassenger.id,
      seatsReserved: 1,
      status: 'confirmed',
      expiresAt: pastExpiration(),
      paymentId: 'test-payment-confirmed-2',
    });
    const cancelledBooking = await createBooking({
      tripId: trip.id,
      passengerId: cancelledPassenger.id,
      seatsReserved: 1,
      status: 'cancelled_by_passenger',
      expiresAt: pastExpiration(),
    });

    const result = await runStrictSweep({ tripIds: [trip.id] });
    const storedTrip = await findTrip(trip.id);

    assert.deepEqual(result, { releasedBookings: 0 });
    assert.equal((await findBooking(pendingBooking.id)).status, 'pending');
    assert.equal((await findBooking(confirmedBooking.id)).status, 'confirmed');
    assert.equal(
      (await findBooking(cancelledBooking.id)).status,
      'cancelled_by_passenger',
    );
    assert.equal(storedTrip.available_seats, 1);
  });

  it('suma varias vencidas del mismo viaje en una sola devolución', async () => {
    const driver = await registerAgent('qa.sweep.driver3@example.com');
    const firstPassenger = await registerUser(
      'qa.sweep.passenger3a@example.com',
    );
    const secondPassenger = await registerUser(
      'qa.sweep.passenger3b@example.com',
    );
    const trip = await createTripAs(driver.agent, { total_seats: 3 });

    await setAvailableSeats(trip.id, 0);

    await createBooking({
      tripId: trip.id,
      passengerId: firstPassenger.id,
      seatsReserved: 1,
      expiresAt: pastExpiration(),
    });
    await createBooking({
      tripId: trip.id,
      passengerId: secondPassenger.id,
      seatsReserved: 2,
      expiresAt: pastExpiration(),
    });

    const result = await runStrictSweep({ tripIds: [trip.id] });
    const storedTrip = await findTrip(trip.id);

    assert.deepEqual(result, { releasedBookings: 2 });
    assert.equal(storedTrip.available_seats, 3);
  });

  it('es idempotente: dos barridos devuelven los asientos una sola vez', async () => {
    const driver = await registerAgent('qa.sweep.driver4@example.com');
    const passenger = await registerUser('qa.sweep.passenger4@example.com');
    const trip = await createTripAs(driver.agent, { total_seats: 3 });

    await setAvailableSeats(trip.id, 2);

    await createBooking({
      tripId: trip.id,
      passengerId: passenger.id,
      seatsReserved: 1,
      expiresAt: pastExpiration(),
    });

    const first = await runStrictSweep({ tripIds: [trip.id] });
    const second = await runStrictSweep({ tripIds: [trip.id] });
    const storedTrip = await findTrip(trip.id);

    assert.deepEqual(first, { releasedBookings: 1 });
    assert.deepEqual(second, { releasedBookings: 0 });
    assert.equal(storedTrip.available_seats, 3);
  });

  it('en modo acotado solo toca los viajes indicados', async () => {
    const driver = await registerAgent('qa.sweep.driver5@example.com');
    const firstPassenger = await registerUser(
      'qa.sweep.passenger5a@example.com',
    );
    const secondPassenger = await registerUser(
      'qa.sweep.passenger5b@example.com',
    );
    const firstTrip = await createTripAs(driver.agent, { total_seats: 2 });
    const secondTrip = await createTripAs(driver.agent, { total_seats: 2 });

    await setAvailableSeats(firstTrip.id, 1);
    await setAvailableSeats(secondTrip.id, 1);

    await createBooking({
      tripId: firstTrip.id,
      passengerId: firstPassenger.id,
      seatsReserved: 1,
      expiresAt: pastExpiration(),
    });
    const secondBooking = await createBooking({
      tripId: secondTrip.id,
      passengerId: secondPassenger.id,
      seatsReserved: 1,
      expiresAt: pastExpiration(),
    });

    const firstResult = await runStrictSweep({ tripIds: [firstTrip.id] });
    const emptyResult = await runStrictSweep({ tripIds: [] });

    assert.deepEqual(firstResult, { releasedBookings: 1 });
    assert.deepEqual(emptyResult, { releasedBookings: 0 });
    assert.equal((await findTrip(firstTrip.id)).available_seats, 2);
    assert.equal((await findTrip(secondTrip.id)).available_seats, 1);
    assert.equal((await findBooking(secondBooking.id)).status, 'pending');
  });

  it('no vence una reserva que pasó a confirmed antes del barrido', async () => {
    const driver = await registerAgent('qa.sweep.driver6@example.com');
    const passenger = await registerUser('qa.sweep.passenger6@example.com');
    const trip = await createTripAs(driver.agent, { total_seats: 2 });

    await setAvailableSeats(trip.id, 1);

    const booking = await createBooking({
      tripId: trip.id,
      passengerId: passenger.id,
      seatsReserved: 1,
      expiresAt: pastExpiration(),
    });

    await pool.query(
      `UPDATE bookings
       SET status = 'confirmed', payment_id = $1
       WHERE id = $2`,
      ['test-payment-confirmed-6', booking.id],
    );

    const result = await runStrictSweep({ tripIds: [trip.id] });

    assert.deepEqual(result, { releasedBookings: 0 });
    assert.equal((await findBooking(booking.id)).status, 'confirmed');
    assert.equal((await findTrip(trip.id)).available_seats, 1);
  });

  it('falla con un error claro si available_seats superaría total_seats', async () => {
    const driver = await registerAgent('qa.sweep.driver7@example.com');
    const passenger = await registerUser('qa.sweep.passenger7@example.com');
    const trip = await createTripAs(driver.agent, { total_seats: 1 });

    // Invariante ya rota a propósito: el viaje está lleno y además tiene una
    // reserva pending que, al vencer, devolvería un asiento de más.
    await setAvailableSeats(trip.id, 1);

    const booking = await createBooking({
      tripId: trip.id,
      passengerId: passenger.id,
      seatsReserved: 1,
      expiresAt: pastExpiration(),
    });

    await assert.rejects(
      runStrictSweep({ tripIds: [trip.id] }),
      /Invariante rota: los asientos liberados superan total_seats/,
    );

    assert.equal((await findBooking(booking.id)).status, 'pending');
    assert.equal((await findTrip(trip.id)).available_seats, 1);
  });

  it('releaseExpiredBookingsSafely no propaga el error del SQL', async () => {
    const originalConsoleError = console.error;
    const loggedErrors = [];

    console.error = (...args) => {
      loggedErrors.push(args);
    };

    try {
      const result = await releaseExpiredBookingsSafely({
        tripIds: ['no-es-un-uuid'],
      });

      assert.deepEqual(result, { releasedBookings: 0 });
      assert.ok(loggedErrors.length > 0);
    } finally {
      console.error = originalConsoleError;
    }
  });

  it('el barrido global no espera por un viaje bloqueado (SKIP LOCKED)', async () => {
    const driver = await registerAgent('qa.sweep.driver8@example.com');
    const passenger = await registerUser('qa.sweep.passenger8@example.com');
    const trip = await createTripAs(driver.agent, { total_seats: 2 });

    await setAvailableSeats(trip.id, 1);

    const booking = await createBooking({
      tripId: trip.id,
      passengerId: passenger.id,
      seatsReserved: 1,
      expiresAt: pastExpiration(),
    });

    const locker = await pool.connect();
    let inTransaction = true;

    try {
      await locker.query('BEGIN');
      await locker.query('SELECT id FROM trips WHERE id = $1 FOR UPDATE', [
        trip.id,
      ]);

      const skipped = await runStrictSweep();

      assert.deepEqual(skipped, { releasedBookings: 0 });
      assert.equal((await findBooking(booking.id)).status, 'pending');
      assert.equal((await findTrip(trip.id)).available_seats, 1);

      await locker.query('ROLLBACK');
      inTransaction = false;

      const released = await runStrictSweep();

      assert.deepEqual(released, { releasedBookings: 1 });
      assert.equal((await findBooking(booking.id)).status, 'expired');
      assert.equal((await findTrip(trip.id)).available_seats, 2);
    } finally {
      if (inTransaction) {
        await locker.query('ROLLBACK').catch(() => {});
      }

      locker.release();
    }
  });

  it('no vence una reserva confirmada por otra transacción antes del COMMIT', async () => {
    const driver = await registerAgent('qa.sweep.driver9@example.com');
    const passenger = await registerUser('qa.sweep.passenger9@example.com');
    const trip = await createTripAs(driver.agent, { total_seats: 2 });

    await setAvailableSeats(trip.id, 1);

    const booking = await createBooking({
      tripId: trip.id,
      passengerId: passenger.id,
      seatsReserved: 1,
      expiresAt: pastExpiration(),
    });

    const confirmer = await pool.connect();
    let inTransaction = true;
    let sweepPromise = null;

    try {
      await confirmer.query('BEGIN');
      await confirmer.query(
        `UPDATE bookings
         SET status = 'confirmed', payment_id = $1
         WHERE id = $2 AND status = 'pending'`,
        ['test-payment-race', booking.id],
      );

      // Sin await: el barrido queda esperando el lock de la fila del booking.
      sweepPromise = runStrictSweep({ tripIds: [trip.id] });

      await sleep(300);
      await confirmer.query('COMMIT');
      inTransaction = false;

      const result = await sweepPromise;
      const storedBooking = await findBooking(booking.id);

      // Si el barrido no llegó a bloquearse en la fila antes del COMMIT, el
      // resultado es el mismo pero el test no prueba la reevaluación: sigue
      // siendo válido, aunque más débil.
      assert.deepEqual(result, { releasedBookings: 0 });
      assert.equal(storedBooking.status, 'confirmed');
      assert.equal(storedBooking.payment_id, 'test-payment-race');
      assert.equal((await findTrip(trip.id)).available_seats, 1);
    } finally {
      if (inTransaction) {
        await confirmer.query('ROLLBACK').catch(() => {});
      }

      if (sweepPromise) {
        await sweepPromise.catch(() => {});
      }

      confirmer.release();
    }
  });
});
