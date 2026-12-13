import pg from 'pg';
import { env } from '../config/env.js';
import { pool, withTransaction } from '../config/db.js';
import { AppError } from '../errors/AppError.js';
import {
  decreaseAvailableSeats,
  expireBookingById,
  expirePendingBookings,
  findActiveBooking,
  findActiveBookingWithTrip,
  findBookingForPassenger,
  findTripForBooking,
  increaseAvailableSeats,
  insertPendingBooking,
  lockTripForBooking,
  lockTripsWithExpiredBookings,
  updateBookingPreferenceId,
} from '../repositories/booking.repository.js';
import { toBookingDetail, toPublicBooking } from '../utils/booking.mapper.js';
import { calculateDepositAmount } from '../utils/deposit.js';
import { isUuid } from '../utils/uuid.js';
import {
  createPaymentPreference,
  MAX_ITEM_TITLE_LENGTH,
  PaymentGatewayError,
} from './mercadopago.gateway.js';

const { Pool } = pg;

const UNIQUE_VIOLATION = '23505';
const FOREIGN_KEY_VIOLATION = '23503';
const ACTIVE_BOOKING_CONSTRAINT = 'bookings_active_trip_passenger_unique';
const PASSENGER_FK_CONSTRAINT = 'bookings_passenger_id_fkey';

const ACTIVE_BOOKING_MESSAGE = 'Ya tenés una reserva activa para este viaje';
const BOOKING_NOT_FOUND_MESSAGE = 'Reserva no encontrada';
const PAYMENT_UNAVAILABLE_MESSAGE =
  'No pudimos iniciar el pago. Intentá de nuevo en unos minutos.';

function isActiveBookingConflict(error) {
  return (
    error.code === UNIQUE_VIOLATION &&
    error.constraint === ACTIVE_BOOKING_CONSTRAINT
  );
}

function isMissingPassengerError(error) {
  return (
    error.code === FOREIGN_KEY_VIOLATION &&
    error.constraint === PASSENGER_FK_CONSTRAINT
  );
}

function groupSeatsByTrip(expiredBookings) {
  const seatsByTrip = new Map();

  for (const booking of expiredBookings) {
    const seats = seatsByTrip.get(booking.trip_id) ?? 0;
    seatsByTrip.set(booking.trip_id, seats + booking.seats_reserved);
  }

  return seatsByTrip;
}

// Exige un cliente que ya esté dentro de una transacción: nunca abre ni cierra
// la suya. La usa la creación de reservas para que el barrido sea parte de su
// misma transacción.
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

// El título se recorta por puntos de código: Array.from evita partir un
// carácter compuesto al medio.
function buildPreferenceTitle(originCity, destinationCity) {
  return Array.from(`Seña: ${originCity} → ${destinationCity}`)
    .slice(0, MAX_ITEM_TITLE_LENGTH)
    .join('');
}

// Mejor esfuerzo: si falla, la reserva queda sin preference_id pero el webhook
// la encuentra por external_reference.
async function saveBookingPreferenceId(bookingId, preferenceId) {
  try {
    await updateBookingPreferenceId(pool, bookingId, preferenceId);
  } catch (error) {
    console.error('Error al guardar el id de la preferencia:', {
      name: error.name,
      code: error.code ?? null,
    });
  }
}

// La compensación abre su propia transacción porque la reserva ya se commiteó.
// Bloquea primero el viaje y después el booking: el mismo orden que la creación
// y el barrido, para no cruzarse con otra transacción.
async function compensateFailedBooking(bookingId, tripId) {
  try {
    await withTransaction(async (client) => {
      const lockedTrip = await lockTripForBooking(client, tripId);

      if (!lockedTrip) {
        throw new Error('No se encontró el viaje al compensar la reserva');
      }

      // RETURNING vacío significa que otro proceso ya la venció o la confirmó:
      // en ese caso los asientos ya no son nuestros para devolverlos.
      const expiredBooking = await expireBookingById(client, bookingId);

      if (!expiredBooking) {
        return;
      }

      if (
        lockedTrip.available_seats + expiredBooking.seats_reserved >
        lockedTrip.total_seats
      ) {
        throw new Error(
          'Invariante rota: los asientos liberados superan total_seats ' +
            `del viaje ${lockedTrip.id}`,
        );
      }

      await increaseAvailableSeats(
        client,
        expiredBooking.trip_id,
        expiredBooking.seats_reserved,
      );
    });
  } catch (error) {
    // La reserva queda pending y vence sola: no se propaga este error para no
    // tapar el fallo original del pago.
    console.error('Error al compensar la reserva:', {
      name: error.name,
      code: error.code ?? null,
    });
  }
}

export async function createBookingForPassenger(passengerId, bookingData) {
  const { trip_id: tripId, seats_reserved: seatsReserved } = bookingData;

  const { booking, originCity, destinationCity } = await withTransaction(
    async (client) => {
      const lockedTrip = await lockTripForBooking(client, tripId);

      if (!lockedTrip) {
        throw new AppError(404, 'Viaje no encontrado');
      }

      // El barrido es obligatorio antes del INSERT: una reserva pending vencida
      // todavía cuenta para el índice UNIQUE de reserva activa. Si falla, el
      // error se propaga y withTransaction revierte toda la reserva.
      await releaseExpiredBookings(client, { tripIds: [tripId] });

      // Se relee el viaje porque el barrido pudo devolver asientos: lo leído
      // antes de bloquear la fila ya no refleja el estado actual.
      const trip = await findTripForBooking(client, tripId);

      if (!trip) {
        throw new AppError(404, 'Viaje no encontrado');
      }

      if (trip.status !== 'scheduled') {
        throw new AppError(409, 'El viaje no está disponible para reservar');
      }

      if (!trip.departure_in_future) {
        throw new AppError(409, 'El viaje ya salió');
      }

      if (trip.driver_id === passengerId) {
        throw new AppError(403, 'No podés reservar tu propio viaje');
      }

      // La duplicada se valida antes que los asientos: quien ya reservó el
      // último asiento debe recibir este mensaje y no "No hay asientos".
      const activeBooking = await findActiveBooking(client, {
        tripId,
        passengerId,
      });

      if (activeBooking) {
        throw new AppError(409, ACTIVE_BOOKING_MESSAGE);
      }

      if (trip.available_seats < seatsReserved) {
        throw new AppError(409, 'No hay asientos suficientes');
      }

      const depositAmount = calculateDepositAmount(
        trip.price_per_seat,
        seatsReserved,
      );

      let bookingRow;

      try {
        bookingRow = await insertPendingBooking(client, {
          tripId,
          passengerId,
          seatsReserved,
          depositAmount,
          expirationMinutes: env.bookingExpirationMinutes,
        });
      } catch (error) {
        // Una sentencia fallida deja la transacción abortada: cualquier consulta
        // posterior fallaría. Por eso acá solo se traduce el error y se lanza;
        // withTransaction hace el ROLLBACK. Los demás errores se re-lanzan.
        if (isActiveBookingConflict(error)) {
          throw new AppError(409, ACTIVE_BOOKING_MESSAGE);
        }

        if (isMissingPassengerError(error)) {
          throw new AppError(401, 'No autenticado');
        }

        throw error;
      }

      const rowCount = await decreaseAvailableSeats(
        client,
        tripId,
        seatsReserved,
      );

      if (rowCount !== 1) {
        throw new AppError(409, 'No hay asientos suficientes');
      }

      return {
        booking: toPublicBooking(bookingRow),
        originCity: trip.origin_city,
        destinationCity: trip.destination_city,
      };
    },
  );

  let preference;

  try {
    // La preferencia se crea después del COMMIT: una llamada externa dentro de
    // la transacción mantendría bloqueado el viaje y frenaría al resto.
    preference = await createPaymentPreference({
      bookingId: booking.id,
      title: buildPreferenceTitle(originCity, destinationCity),
      amount: booking.deposit_amount,
      expiresAt: booking.expires_at,
    });
  } catch (error) {
    await compensateFailedBooking(booking.id, booking.trip_id);

    if (error instanceof PaymentGatewayError) {
      // Pendiente de limpieza: el gateway ya loguea los fallos técnicos. Acá
      // se loguea igual para cubrir los errores de configuración.
      console.error('Error al iniciar el pago:', {
        name: error.name,
        reason: error.reason,
        httpStatus: error.httpStatus ?? null,
      });

      throw new AppError(502, PAYMENT_UNAVAILABLE_MESSAGE);
    }

    throw error;
  }

  await saveBookingPreferenceId(booking.id, preference.preferenceId);

  return { booking, paymentUrl: preference.paymentUrl };
}

// Lectura pura: no ejecuta el barrido ni abre transacción. El 404 es el mismo
// para una reserva inexistente y una ajena, para no filtrar qué ids existen.
export async function getBookingForPassenger(passengerId, bookingId) {
  if (!isUuid(bookingId)) {
    throw new AppError(404, BOOKING_NOT_FOUND_MESSAGE);
  }

  const bookingRow = await findBookingForPassenger(
    pool,
    bookingId,
    passengerId,
  );

  if (!bookingRow) {
    throw new AppError(404, BOOKING_NOT_FOUND_MESSAGE);
  }

  return toBookingDetail(bookingRow);
}

// Lectura pura de la reserva activa del pasajero en un viaje: sin barrido, sin
// transacción y sin FOR UPDATE. Una reserva pending vencida sin barrer se
// devuelve igual, con is_expired en true, porque el webhook todavía puede
// confirmarla. La ausencia de reserva activa no es un 404: es { booking: null }.
export async function getMyBookingForTrip(passengerId, tripId) {
  if (!isUuid(tripId)) {
    throw new AppError(404, 'Viaje no encontrado');
  }

  const bookingRow = await findActiveBookingWithTrip(pool, {
    tripId,
    passengerId,
  });

  if (!bookingRow) {
    throw new AppError(404, 'Viaje no encontrado');
  }

  if (!bookingRow.has_active_booking) {
    return null;
  }

  return toBookingDetail(bookingRow);
}
