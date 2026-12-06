import { pool } from './db.js';

const MINUTE_MS = 60 * 1000;

// Fechas relativas a ahora: los tests no dependen del calendario.
export function pastExpiration() {
  return new Date(Date.now() - 5 * MINUTE_MS);
}

export function futureExpiration() {
  return new Date(Date.now() + 20 * MINUTE_MS);
}

export async function createBooking({
  tripId,
  passengerId,
  seatsReserved = 1,
  status = 'pending',
  expiresAt = null,
  paymentId = null,
  depositAmount = 100,
}) {
  const { rows } = await pool.query(
    `INSERT INTO bookings (
       trip_id, passenger_id, seats_reserved, deposit_amount,
       status, expires_at, payment_id
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id, trip_id, passenger_id, seats_reserved, deposit_amount,
               status, expires_at, payment_id`,
    [
      tripId,
      passengerId,
      seatsReserved,
      depositAmount,
      status,
      expiresAt,
      paymentId,
    ],
  );

  return rows[0];
}

export async function setAvailableSeats(tripId, availableSeats) {
  await pool.query('UPDATE trips SET available_seats = $1 WHERE id = $2', [
    availableSeats,
    tripId,
  ]);
}

export async function findBooking(id) {
  const { rows } = await pool.query(
    `SELECT id, trip_id, passenger_id, seats_reserved, deposit_amount,
            status, expires_at, payment_id, preference_id
     FROM bookings
     WHERE id = $1`,
    [id],
  );

  return rows[0] ?? null;
}

// En los tests de fallo del pago no hay id en la respuesta: se busca la
// reserva creada por este pasajero para ese viaje.
export async function findBookingByTripAndPassenger(tripId, passengerId) {
  const { rows } = await pool.query(
    `SELECT id, trip_id, passenger_id, seats_reserved, deposit_amount,
            status, expires_at, payment_id, preference_id
     FROM bookings
     WHERE trip_id = $1
       AND passenger_id = $2
     ORDER BY created_at DESC
     LIMIT 1`,
    [tripId, passengerId],
  );

  return rows[0] ?? null;
}

export async function findTrip(id) {
  const { rows } = await pool.query(
    `SELECT id, total_seats, available_seats
     FROM trips
     WHERE id = $1`,
    [id],
  );

  return rows[0] ?? null;
}
