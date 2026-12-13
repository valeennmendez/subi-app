import { calculateTotalAmount } from './deposit.js';

// deposit_amount se devuelve como string, tal cual lo entrega pg para
// NUMERIC: no se convierte a Number para no perder precisión.
export function toPublicBooking(row) {
  return {
    id: row.id,
    trip_id: row.trip_id,
    seats_reserved: row.seats_reserved,
    deposit_amount: row.deposit_amount,
    status: row.status,
    expires_at: row.expires_at,
    created_at: row.created_at,
  };
}

// Respuesta completa de una reserva con su viaje. La comparten la consulta de
// una reserva propia (por id de booking) y la consulta de la reserva propia en
// un viaje, para que la forma sea idéntica.
export function toBookingDetail(row) {
  return {
    ...toPublicBooking(row),
    total_amount: calculateTotalAmount(
      row.price_per_seat,
      row.seats_reserved,
    ),
    is_expired: row.is_expired,
    trip: {
      origin_city: row.origin_city,
      destination_city: row.destination_city,
      departure_time: row.departure_time,
      price_per_seat: row.price_per_seat,
      status: row.trip_status,
    },
  };
}
