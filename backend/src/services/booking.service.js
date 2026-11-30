import pg from 'pg';
import { env } from '../config/env.js';
import { pool, withTransaction } from '../config/db.js';
import {
  expirePendingBookings,
  increaseAvailableSeats,
  lockTripsWithExpiredBookings,
} from '../repositories/booking.repository.js';

const { Pool } = pg;

function groupSeatsByTrip(expiredBookings) {
  const seatsByTrip = new Map();

  for (const booking of expiredBookings) {
    const seats = seatsByTrip.get(booking.trip_id) ?? 0;
    seatsByTrip.set(booking.trip_id, seats + booking.seats_reserved);
  }

  return seatsByTrip;
}

// Exige un cliente que ya esté dentro de una transacción: nunca abre ni cierra
// la suya. La creación de reservas (rama siguiente) lo llama así para que el
// barrido sea parte de su misma transacción.
export async function releaseExpiredBookings(client, { tripIds = null } = {}) {
  if (!client || client instanceof Pool) {
    throw new Error(
      'releaseExpiredBookings requiere un cliente en transacción; ' +
        'usá releaseExpiredBookingsSafely para abrir una',
    );
  }

  if (Array.isArray(tripIds) && tripIds.length === 0) {
    return { releasedBookings: 0 };
  }

  const trips = await lockTripsWithExpiredBookings(client, tripIds);

  if (trips.length === 0) {
    return { releasedBookings: 0 };
  }

  const lockedTripIds = trips.map((trip) => trip.id);
  const expiredBookings = await expirePendingBookings(client, lockedTripIds);
  const seatsByTrip = groupSeatsByTrip(expiredBookings);

  // available_seats viene de la fila bloqueada, así que ningún otro proceso
  // pudo cambiarlo. Se valida todo antes de actualizar para fallar entero.
  for (const trip of trips) {
    const seats = seatsByTrip.get(trip.id);

    if (seats === undefined) {
      continue;
    }

    if (trip.available_seats + seats > trip.total_seats) {
      throw new Error(
        'Invariante rota: los asientos liberados superan total_seats ' +
          `del viaje ${trip.id}`,
      );
    }
  }

  for (const trip of trips) {
    const seats = seatsByTrip.get(trip.id);

    if (seats === undefined) {
      continue;
    }

    await increaseAvailableSeats(client, trip.id, seats);
  }

  return { releasedBookings: expiredBookings.length };
}

// Abre su propia transacción y nunca propaga el error: una lectura no debe
// romperse porque falle el barrido.
export async function releaseExpiredBookingsSafely({ tripIds = null } = {}) {
  if (Array.isArray(tripIds) && tripIds.length === 0) {
    return { releasedBookings: 0 };
  }

  try {
    return await withTransaction((client) =>
      releaseExpiredBookings(client, { tripIds }),
    );
  } catch (error) {
    console.error('Error al liberar reservas vencidas:', {
      name: error.name,
      code: error.code ?? null,
    });

    if (env.nodeEnv !== 'production') {
      console.error(error.stack);
    }

    return { releasedBookings: 0 };
  }
}
