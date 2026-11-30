import './setup.js';
import assert from 'node:assert/strict';
import { after, beforeEach, describe, it } from 'node:test';
import request from 'supertest';
import { app } from '../src/app.js';
import { buildUser, newAgent } from './helpers/auth.js';
import {
  createBooking,
  findBooking,
  futureExpiration,
  pastExpiration,
  setAvailableSeats,
} from './helpers/bookings.js';
import {
  closePool,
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

describe('barrido al leer viajes', () => {
  beforeEach(truncateBookingsTripsAndUsers);
  after(closePool);

  it('GET /api/trips/:id devuelve los asientos ya liberados', async () => {
    const driver = await registerAgent('qa.read.detail.driver@example.com');
    const passenger = await registerUser(
      'qa.read.detail.passenger@example.com',
    );
    const trip = await createTripAs(driver.agent, { total_seats: 2 });

    await setAvailableSeats(trip.id, 0);

    const booking = await createBooking({
      tripId: trip.id,
      passengerId: passenger.id,
      seatsReserved: 2,
      expiresAt: pastExpiration(),
    });

    const response = await request(app).get(`/api/trips/${trip.id}`);

    assert.equal(response.status, 200);
    assert.equal(response.body.trip.available_seats, 2);
    assert.equal((await findBooking(booking.id)).status, 'expired');
  });

  it('GET /api/trips/mine devuelve los asientos ya liberados', async () => {
    const driver = await registerAgent('qa.read.mine.driver@example.com');
    const passenger = await registerUser('qa.read.mine.passenger@example.com');
    const trip = await createTripAs(driver.agent, { total_seats: 2 });

    await setAvailableSeats(trip.id, 0);

    const booking = await createBooking({
      tripId: trip.id,
      passengerId: passenger.id,
      seatsReserved: 2,
      expiresAt: pastExpiration(),
    });

    const response = await driver.agent.get('/api/trips/mine');

    assert.equal(response.status, 200);
    assert.equal(response.body.trips.length, 1);
    assert.equal(response.body.trips[0].id, trip.id);
    assert.equal(response.body.trips[0].available_seats, 2);
    assert.equal((await findBooking(booking.id)).status, 'expired');
  });

  it('GET /api/trips devuelve los asientos ya liberados', async () => {
    const driver = await registerAgent('qa.read.search.driver@example.com');
    const passenger = await registerUser(
      'qa.read.search.passenger@example.com',
    );
    const trip = await createTripAs(driver.agent, {
      origin_city: 'Liberado',
      destination_city: 'Córdoba',
      total_seats: 2,
    });

    await setAvailableSeats(trip.id, 0);

    const booking = await createBooking({
      tripId: trip.id,
      passengerId: passenger.id,
      seatsReserved: 2,
      expiresAt: pastExpiration(),
    });

    const response = await request(app)
      .get('/api/trips')
      .query({ origin: 'Liberado' });

    assert.equal(response.status, 200);
    assert.equal(response.body.trips.length, 1);
    assert.equal(response.body.trips[0].id, trip.id);
    assert.equal(response.body.trips[0].available_seats, 2);
    assert.equal((await findBooking(booking.id)).status, 'expired');
  });

  it('una pending no vencida no libera asientos en ningún endpoint', async () => {
    const driver = await registerAgent('qa.read.future.driver@example.com');
    const passenger = await registerUser(
      'qa.read.future.passenger@example.com',
    );
    const trip = await createTripAs(driver.agent, {
      origin_city: 'Vigente',
      destination_city: 'Córdoba',
      total_seats: 2,
    });

    await setAvailableSeats(trip.id, 1);

    const booking = await createBooking({
      tripId: trip.id,
      passengerId: passenger.id,
      seatsReserved: 1,
      expiresAt: futureExpiration(),
    });

    const detailResponse = await request(app).get(`/api/trips/${trip.id}`);
    const mineResponse = await driver.agent.get('/api/trips/mine');
    const searchResponse = await request(app)
      .get('/api/trips')
      .query({ origin: 'Vigente' });

    assert.equal(detailResponse.status, 200);
    assert.equal(detailResponse.body.trip.available_seats, 1);
    assert.equal(mineResponse.status, 200);
    assert.equal(mineResponse.body.trips[0].available_seats, 1);
    assert.equal(searchResponse.status, 200);
    assert.equal(searchResponse.body.trips[0].available_seats, 1);
    assert.equal((await findBooking(booking.id)).status, 'pending');
  });
});
