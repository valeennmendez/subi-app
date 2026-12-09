import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import jwt from 'jsonwebtoken';

const currentDirectory = path.dirname(fileURLToPath(import.meta.url));
const envPath = path.resolve(currentDirectory, '../../.env');

dotenv.config({ path: envPath, quiet: true });

const requiredVariables = [
  'PORT',
  'NODE_ENV',
  'DATABASE_URL',
  'FRONTEND_URL',
  'JWT_SECRET',
  'JWT_EXPIRES_IN',
];

const missingVariables = requiredVariables.filter(
  (name) => !process.env[name] || process.env[name].trim() === '',
);

if (missingVariables.length > 0) {
  console.error(
    `Faltan variables de entorno obligatorias: ${missingVariables.join(', ')}`,
  );
  process.exit(1);
}

const jwtSecret = process.env.JWT_SECRET.trim();
const jwtExpiresIn = process.env.JWT_EXPIRES_IN.trim();

if (jwtSecret.length < 32) {
  console.error('La variable JWT_SECRET debe tener al menos 32 caracteres');
  process.exit(1);
}

try {
  jwt.sign({ check: 'startup' }, jwtSecret, {
    algorithm: 'HS256',
    expiresIn: jwtExpiresIn,
  });
} catch {
  console.error('La variable JWT_EXPIRES_IN no es válida');
  process.exit(1);
}

const rawBookingExpirationMinutes = process.env.BOOKING_EXPIRATION_MINUTES;
const bookingExpirationMinutes =
  rawBookingExpirationMinutes === undefined ||
  rawBookingExpirationMinutes.trim() === ''
    ? 20
    : Number(rawBookingExpirationMinutes);

if (
  !Number.isInteger(bookingExpirationMinutes) ||
  bookingExpirationMinutes <= 0
) {
  console.error(
    'La variable BOOKING_EXPIRATION_MINUTES debe ser un entero positivo',
  );
  process.exit(1);
}

const port = Number(process.env.PORT);

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('La variable PORT debe ser un número entre 1 y 65535');
  process.exit(1);
}

// Opcionales: el backend arranca sin credenciales de MercadoPago. Una variable
// vacía se trata como ausente.
function readOptionalVariable(name) {
  const value = process.env[name];

  if (value === undefined || value.trim() === '') {
    return undefined;
  }

  return value.trim();
}

const mpAccessToken = readOptionalVariable('MP_ACCESS_TOKEN');
const mpWebhookSecret = readOptionalVariable('MP_WEBHOOK_SECRET');

const rawBackendPublicUrl = readOptionalVariable('BACKEND_PUBLIC_URL');
let backendPublicUrl;

if (rawBackendPublicUrl !== undefined) {
  try {
    const parsed = new URL(rawBackendPublicUrl);

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('protocolo no soportado');
    }

    backendPublicUrl = rawBackendPublicUrl;
  } catch {
    // Solo se muestra el nombre, nunca el valor.
    console.error('La variable BACKEND_PUBLIC_URL debe ser una URL válida');
    process.exit(1);
  }
}

export const env = Object.freeze({
  port,
  nodeEnv: process.env.NODE_ENV,
  databaseUrl: process.env.DATABASE_URL,
  frontendUrl: process.env.FRONTEND_URL,
  jwtSecret,
  jwtExpiresIn,
  bookingExpirationMinutes,
  mpAccessToken,
  mpWebhookSecret,
  backendPublicUrl,
});
