// Bloquea los viajes con reservas pending vencidas. En modo global usa
// SKIP LOCKED para no esperar por viajes tomados por otra transacción. El
// ORDER BY id fija un orden de bloqueo común a todos los barridos.
export async function lockTripsWithExpiredBookings(db, tripIds = null) {
  const conditions = [
    `EXISTS (
       SELECT 1
       FROM bookings b
       WHERE b.trip_id = t.id
         AND b.status = 'pending'
         AND b.expires_at < now()
     )`,
  ];
  const values = [];

  if (tripIds !== null) {
    values.push(tripIds);
    conditions.push(`t.id = ANY($1::uuid[])`);
  }

  const lockClause = tripIds === null ? 'FOR UPDATE SKIP LOCKED' : 'FOR UPDATE';

  const { rows } = await db.query(
    `SELECT t.id, t.total_seats, t.available_seats
     FROM trips t
     WHERE ${conditions.join(' AND ')}
     ORDER BY t.id
     ${lockClause}`,
    values,
  );

  return rows;
}

// RETURNING devuelve solo las filas que este UPDATE cambió. Así los asientos
// a devolver no incluyen reservas que otra transacción confirmó en el medio.
export async function expirePendingBookings(db, tripIds) {
  const { rows } = await db.query(
    `UPDATE bookings
     SET status = 'expired'
     WHERE status = 'pending'
       AND expires_at < now()
       AND trip_id = ANY($1::uuid[])
     RETURNING trip_id, seats_reserved`,
    [tripIds],
  );

  return rows;
}

// RETURNING solo devuelve la fila si este proceso la pasó de pending a
// expired: si otro ya la venció o la confirmó, no hay asientos que devolver.
export async function expireBookingById(db, bookingId) {
  const { rows } = await db.query(
    `UPDATE bookings
     SET status = 'expired'
     WHERE id = $1
       AND status = 'pending'
     RETURNING trip_id, seats_reserved`,
    [bookingId],
  );

  return rows[0] ?? null;
}

export async function increaseAvailableSeats(db, tripId, seats) {
  await db.query(
    `UPDATE trips
     SET available_seats = available_seats + $1
     WHERE id = $2`,
    [seats, tripId],
  );
}

// La creación de reservas bloquea siempre primero trips y después bookings,
// el mismo orden que usa el barrido, para que dos transacciones no se
// bloqueen mutuamente.
//
// Devuelve los asientos porque la compensación del pago necesita validar la
// invariante antes de devolverlos.
export async function lockTripForBooking(db, tripId) {
  const { rows } = await db.query(
    `SELECT id, total_seats, available_seats
     FROM trips
     WHERE id = $1
     FOR UPDATE`,
    [tripId],
  );

  return rows[0] ?? null;
}

export async function findTripForBooking(db, tripId) {
  const { rows } = await db.query(
    `SELECT status, driver_id, available_seats, price_per_seat,
            origin_city, destination_city,
            (departure_time > now()) AS departure_in_future
     FROM trips
     WHERE id = $1
     LIMIT 1`,
    [tripId],
  );

  return rows[0] ?? null;
}

export async function findActiveBooking(db, { tripId, passengerId }) {
  const { rows } = await db.query(
    `SELECT id
     FROM bookings
     WHERE trip_id = $1
       AND passenger_id = $2
       AND status IN ('pending', 'confirmed')
     LIMIT 1`,
    [tripId, passengerId],
  );

  return rows[0] ?? null;
}

// expires_at se calcula con el reloj de la base: no depende del reloj de
// JavaScript y queda consistente con el barrido, que también usa now().
export async function insertPendingBooking(
  db,
  { tripId, passengerId, seatsReserved, depositAmount, expirationMinutes },
) {
  const { rows } = await db.query(
    `INSERT INTO bookings (
       trip_id, passenger_id, seats_reserved, deposit_amount, status, expires_at
     )
     VALUES ($1, $2, $3, $4, 'pending', now() + make_interval(mins => $5::int))
     RETURNING id, trip_id, seats_reserved, deposit_amount, status,
               expires_at, created_at`,
    [tripId, passengerId, seatsReserved, depositAmount, expirationMinutes],
  );

  return rows[0];
}

// Lectura pura: sin FOR UPDATE ni transacción. El filtro de dueño va en el
// WHERE para no cargar nunca una reserva ajena. is_expired usa el reloj de la
// base y la misma comparación que el barrido (expires_at < now()).
export async function findBookingForPassenger(db, bookingId, passengerId) {
  const { rows } = await db.query(
    `SELECT b.id, b.trip_id, b.seats_reserved, b.deposit_amount, b.status,
            b.expires_at, b.created_at,
            COALESCE(
              b.status = 'pending' AND b.expires_at < now(),
              false
            ) AS is_expired,
            t.origin_city, t.destination_city, t.departure_time,
            t.price_per_seat, t.status AS trip_status
     FROM bookings b
     JOIN trips t ON t.id = b.trip_id
     WHERE b.id = $1
       AND b.passenger_id = $2
     LIMIT 1`,
    [bookingId, passengerId],
  );

  return rows[0] ?? null;
}

// Lectura pura de la reserva activa del pasajero en un viaje: sin FOR UPDATE ni
// transacción. La consulta arranca en el viaje y las condiciones de la reserva
// van en el ON para que un viaje sin reserva activa devuelva una fila con las
// columnas de bookings en NULL, distinta de un viaje inexistente (sin filas).
// El índice parcial de reserva activa garantiza como máximo una reserva.
// has_active_booking es interno: la respuesta pública la arma el mapper.
export async function findActiveBookingWithTrip(db, { tripId, passengerId }) {
  const { rows } = await db.query(
    `SELECT b.id, b.trip_id, b.seats_reserved, b.deposit_amount, b.status,
            b.expires_at, b.created_at,
            COALESCE(
              b.status = 'pending' AND b.expires_at < now(),
              false
            ) AS is_expired,
            (b.id IS NOT NULL) AS has_active_booking,
            t.origin_city, t.destination_city, t.departure_time,
            t.price_per_seat, t.status AS trip_status
     FROM trips t
     LEFT JOIN bookings b
       ON b.trip_id = t.id
      AND b.passenger_id = $2
      AND b.status IN ('pending', 'confirmed')
     WHERE t.id = $1`,
    [tripId, passengerId],
  );

  return rows[0] ?? null;
}

// Se guarda como mejor esfuerzo después de crear la preferencia: si falla, el
// webhook encuentra la reserva por external_reference.
export async function updateBookingPreferenceId(db, bookingId, preferenceId) {
  await db.query(
    `UPDATE bookings
     SET preference_id = $1
     WHERE id = $2`,
    [preferenceId, bookingId],
  );
}

// El webhook bloquea solo esta fila de bookings: el orden de bloqueo del
// proyecto es trips antes que bookings y este flujo no pide trips.
export async function findBookingForPaymentForUpdate(db, bookingId) {
  const { rows } = await db.query(
    `SELECT id, status, deposit_amount, expires_at, payment_id
     FROM bookings
     WHERE id = $1
     FOR UPDATE`,
    [bookingId],
  );

  return rows[0] ?? null;
}

// La condición status = 'pending' es la transición condicional que hace
// idempotente al webhook; con la fila bloqueada también es una red de
// seguridad. RETURNING vacío significa que la fila no estaba pending.
export async function confirmBookingPayment(db, bookingId, paymentId) {
  const { rows } = await db.query(
    `UPDATE bookings
     SET status = 'confirmed', payment_id = $1
     WHERE id = $2
       AND status = 'pending'
     RETURNING id`,
    [paymentId, bookingId],
  );

  return rows[0] ?? null;
}

// Pago aprobado de una reserva ya vencida: se guarda para resolverlo a mano,
// sin cambiar el estado (la reserva no se revive). payment_id es UNIQUE, así
// que un segundo pago no se guarda.
export async function savePaymentIdOnExpiredBooking(db, bookingId, paymentId) {
  const { rows } = await db.query(
    `UPDATE bookings
     SET payment_id = $1
     WHERE id = $2
       AND status = 'expired'
       AND payment_id IS NULL
     RETURNING id`,
    [paymentId, bookingId],
  );

  return rows[0] ?? null;
}

// El WHERE vuelve a comprobar los asientos: es una defensa extra además del
// CHECK de la base y del chequeo previo en el service.
export async function decreaseAvailableSeats(db, tripId, seats) {
  const { rowCount } = await db.query(
    `UPDATE trips
     SET available_seats = available_seats - $1
     WHERE id = $2
       AND available_seats >= $1`,
    [seats, tripId],
  );

  return rowCount;
}
