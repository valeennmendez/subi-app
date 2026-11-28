SET client_encoding = 'UTF8';

BEGIN;

-- Columnas para la reserva con vencimiento y el webhook de MercadoPago.
ALTER TABLE bookings
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS preference_id VARCHAR(255);

-- Barrido de reservas vencidas: solo interesan las pending.
CREATE INDEX IF NOT EXISTS bookings_expires_at_pending_idx
  ON bookings (expires_at)
  WHERE status = 'pending';

-- Un pasajero no puede tener dos reservas activas en el mismo viaje.
-- expired y cancelled_by_passenger quedan fuera, así puede volver a reservar.
CREATE UNIQUE INDEX IF NOT EXISTS bookings_active_trip_passenger_unique
  ON bookings (trip_id, passenger_id)
  WHERE status IN ('pending', 'confirmed');

-- Toda reserva pending debe tener vencimiento.
ALTER TABLE bookings
  ADD CONSTRAINT bookings_pending_requires_expires_at
    CHECK (status <> 'pending' OR expires_at IS NOT NULL);

-- Toda reserva confirmed debe tener pago asociado.
ALTER TABLE bookings
  ADD CONSTRAINT bookings_confirmed_requires_payment
    CHECK (status <> 'confirmed' OR payment_id IS NOT NULL);

-- La seña siempre es mayor a cero (004 permitía 0).
ALTER TABLE bookings
  DROP CONSTRAINT IF EXISTS bookings_deposit_amount_non_negative;

ALTER TABLE bookings
  ADD CONSTRAINT bookings_deposit_amount_positive
    CHECK (deposit_amount > 0);

COMMIT;
