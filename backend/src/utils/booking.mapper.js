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
