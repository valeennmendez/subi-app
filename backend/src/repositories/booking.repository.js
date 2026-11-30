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

export async function increaseAvailableSeats(db, tripId, seats) {
  await db.query(
    `UPDATE trips
     SET available_seats = available_seats + $1
     WHERE id = $2`,
    [seats, tripId],
  );
}
