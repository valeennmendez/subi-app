import '../setup.js';
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import request from 'supertest';
import { app } from '../../src/app.js';
import { buildUser } from './auth.js';
import { createBooking, futureExpiration } from './bookings.js';
import { insertTrip } from './trips.js';

// Doble de fetch del webhook de pagos: cada id de pago se despacha a su propio
// stub. Las llamadas no configuradas se registran y responden 500 en vez de
// lanzar, porque getPaymentById envuelve fetch en try/catch y una excepción se
// convertiría en network_error, ocultando el problema.
export const MP_PAYMENTS_URL = 'https://api.mercadopago.com/v1/payments';

// La seña se guarda como NUMERIC(10,2) y se lee como string; MercadoPago
// devuelve el monto como número. Los dos representan los mismos centavos.
export const DEFAULT_DEPOSIT_AMOUNT = '1234.56';
export const DEFAULT_PAYMENT_AMOUNT = 1234.56;

const JSON_HEADERS = { 'Content-Type': 'application/json' };

let fetchCalls = [];
let unexpectedCalls = [];
let paymentStubs = new Map();
let userCounter = 0;

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: JSON_HEADERS,
  });
}

export function installPaymentFetch() {
  fetchCalls = [];
  unexpectedCalls = [];
  paymentStubs = new Map();

  mock.method(globalThis, 'fetch', async (url, init) => {
    fetchCalls.push({ url, init });

    const prefix = `${MP_PAYMENTS_URL}/`;
    const paymentId = url.startsWith(prefix)
      ? decodeURIComponent(url.slice(prefix.length))
      : null;
    const stub = paymentId === null ? undefined : paymentStubs.get(paymentId);

    if (stub === undefined) {
      unexpectedCalls.push({
        url,
        reason:
          paymentId === null ? 'URL fuera del prefijo' : 'pago sin handler',
      });

      return jsonResponse({ message: 'doble de fetch sin configurar' }, 500);
    }

    return stub(paymentId);
  });
}

export function paymentFetchCalls() {
  return fetchCalls;
}

// Se llama en el afterEach de cada archivo: si el doble recibió una llamada
// inesperada, el test falla aunque el flujo la haya tapado con un 502.
export function assertNoUnexpectedFetchCalls() {
  assert.deepEqual(unexpectedCalls, []);
}

export function paymentPayload(overrides = {}) {
  return {
    status: 'approved',
    external_reference: null,
    transaction_amount: DEFAULT_PAYMENT_AMOUNT,
    currency_id: 'ARS',
    ...overrides,
  };
}

export function stubPayment(paymentId, overrides = {}) {
  paymentStubs.set(paymentId, () =>
    jsonResponse(paymentPayload(overrides)),
  );
}

export function stubPaymentError(paymentId, status) {
  paymentStubs.set(paymentId, () =>
    jsonResponse({ message: 'detalle' }, status),
  );
}

// Rechaza la consulta sin esperas reales: getPaymentById traduce TimeoutError
// a timeout y cualquier otro error a network_error.
export function stubPaymentThrow(paymentId, error) {
  paymentStubs.set(paymentId, () => {
    throw error;
  });
}

// Responde con un cuerpo crudo: permite simular una respuesta que no es JSON,
// que getPaymentById traduce a invalid_response.
export function stubPaymentRawBody(paymentId, body, status = 200) {
  paymentStubs.set(paymentId, () =>
    new Response(body, { status, headers: JSON_HEADERS }),
  );
}

// Usuarios reales por la API: la reserva necesita filas válidas de users.
export async function registerUser(overrides = {}) {
  userCounter += 1;

  const response = await request(app)
    .post('/api/auth/register')
    .send(
      buildUser({
        email: `qa.payment.${userCounter}@example.com`,
        ...overrides,
      }),
    );

  assert.equal(response.status, 201);

  return response.body.user;
}

// Inserta el viaje sin pasar por la API: los tests fijan available_seats a
// mano y no dependen de la validación de fechas del endpoint.
export async function createTrip(
  driverId,
  { totalSeats = 3, availableSeats = totalSeats, pricePerSeat = 1500 } = {},
) {
  return insertTrip({ driverId, totalSeats, availableSeats, pricePerSeat });
}

export async function createReservation({
  tripId,
  passengerId,
  seatsReserved = 1,
  status = 'pending',
  expiresAt = futureExpiration(),
  paymentId = null,
  depositAmount = DEFAULT_DEPOSIT_AMOUNT,
}) {
  return createBooking({
    tripId,
    passengerId,
    seatsReserved,
    status,
    expiresAt,
    paymentId,
    depositAmount,
  });
}
