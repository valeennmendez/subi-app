import pg from 'pg';
import { env } from './env.js';

const { Pool } = pg;

export const pool = new Pool({
  connectionString: env.databaseUrl,
});

pool.on('error', (error) => {
  console.error(
    'Error inesperado en el pool de PostgreSQL:',
    error.code ?? 'sin código',
  );
});

// Ejecuta callback dentro de una transacción propia. Quien necesite usar la
// transacción de otro (por ejemplo el barrido dentro de la creación de una
// reserva) recibe el cliente y no llama a esta función.
//
// pg-pool destruye al cliente, en vez de devolverlo al pool, cuando
// release() recibe un error (o cualquier valor truthy).
export async function withTransaction(callback) {
  const client = await pool.connect();
  let destroyWithError = null;

  try {
    await client.query('BEGIN');
  } catch (error) {
    // Si no se pudo iniciar la transacción, el cliente no es reutilizable.
    client.release(error);
    throw error;
  }

  try {
    const result = await callback(client);
    await client.query('COMMIT');

    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      // El cliente quedó en un estado incierto: se destruye en el finally.
      // Se conserva el error original, no el del ROLLBACK.
      destroyWithError = rollbackError;
    }

    throw error;
  } finally {
    if (destroyWithError) {
      client.release(destroyWithError);
    } else {
      client.release();
    }
  }
}

export async function verifyDatabaseConnection() {
  await pool.query('SELECT 1');
  console.log('conexión a la base OK');
}
