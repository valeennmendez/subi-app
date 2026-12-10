import { env } from '../config/env.js';

// Módulo delgado sobre la API de preferencias de Checkout Pro. No toca la base
// de datos ni conoce la lógica de reservas: solo arma la preferencia y la envía.
const MP_PREFERENCES_URL = 'https://api.mercadopago.com/checkout/preferences';
const MP_PAYMENTS_URL = 'https://api.mercadopago.com/v1/payments';

// Las llamadas a MercadoPago no deben colgar la respuesta del endpoint.
const REQUEST_TIMEOUT_MS = 10_000;

// La vigencia arranca un minuto antes de ahora para tolerar que el reloj del
// servidor esté adelantado respecto del de MercadoPago.
const EXPIRATION_START_SKEW_MS = 60_000;

// Tope conservador para el título del ítem: no se encontró el límite en la
// documentación oficial, así que se elige un valor chico y explícito.
export const MAX_ITEM_TITLE_LENGTH = 100;

// Las pantallas de retorno las crea la rama 5: hasta entonces estas rutas no
// existen en el frontend.
const BACK_URL_PATHS = {
  success: '/reservas/pago/exito',
  pending: '/reservas/pago/pendiente',
  failure: '/reservas/pago/error',
};

// Argentina está en UTC-3 todo el año (no tiene horario de verano).
const ARGENTINA_OFFSET_MS = 3 * 60 * 60 * 1000;

export class PaymentGatewayError extends Error {
  constructor(message, { reason = 'gateway_error', httpStatus = null } = {}) {
    super(message);
    this.name = 'PaymentGatewayError';
    this.reason = reason;
    this.httpStatus = httpStatus;
  }
}

function pickOption(value, fallback) {
  return value === undefined ? fallback : value;
}

function trimTrailingSlashes(value) {
  return value.replace(/\/+$/, '');
}

// Con URLs locales MercadoPago responde 400 ("auto_return invalid.
// back_url.success must be defined"), verificado contra la sandbox real. Las
// back_urls locales sí se aceptan, así que solo hay que omitir auto_return.
function isLocalUrl(url) {
  const { hostname } = new URL(url);
  const normalized = hostname.toLowerCase();

  return (
    normalized === 'localhost' ||
    normalized.endsWith('.localhost') ||
    normalized === '[::1]' ||
    normalized === '::1' ||
    normalized === '0.0.0.0' ||
    /^127(?:\.\d{1,3}){3}$/.test(normalized)
  );
}

// Resta el offset antes de formatear: así el instante no cambia. Reemplazar
// solo la "Z" por "-03:00" correría la hora tres horas.
function toMercadoPagoDate(value) {
  const date = value instanceof Date ? value : new Date(value);

  if (Number.isNaN(date.getTime())) {
    throw new PaymentGatewayError('La fecha de vencimiento no es válida', {
      reason: 'invalid_expiration',
    });
  }

  const shifted = new Date(date.getTime() - ARGENTINA_OFFSET_MS);

  return shifted.toISOString().replace('Z', '-03:00');
}

function parseAmount(amount) {
  const value = typeof amount === 'string' ? Number(amount) : amount;

  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new PaymentGatewayError('El monto de la seña no es válido', {
      reason: 'invalid_amount',
    });
  }

  return value;
}

function validateTitle(title) {
  if (
    typeof title !== 'string' ||
    title.trim() === '' ||
    Array.from(title).length > MAX_ITEM_TITLE_LENGTH
  ) {
    throw new PaymentGatewayError(
      `El título de la preferencia debe tener entre 1 y ${MAX_ITEM_TITLE_LENGTH} caracteres`,
      { reason: 'invalid_title' },
    );
  }
}

// La operación, el estado HTTP, el motivo y el nombre del error son lo único
// que se loguea: nunca el token, el id del pago, el cuerpo de la solicitud ni
// el de la respuesta.
function logGatewayFailure(operation, reason, httpStatus = null) {
  console.error(`Error al ${operation}:`, {
    name: 'PaymentGatewayError',
    reason,
    httpStatus,
  });
}

function readPreferenceUrl(payload) {
  // `init_point` es el enlace principal; `sandbox_init_point` queda como
  // respaldo para credenciales de prueba. Un único lugar para cambiarlo.
  const candidates = [payload?.init_point, payload?.sandbox_init_point];
  const url = candidates.find(
    (candidate) => typeof candidate === 'string' && candidate.trim() !== '',
  );

  return url ?? null;
}

export async function createPaymentPreference(
  { bookingId, title, amount, expiresAt },
  options = {},
) {
  // Se leen en cada llamada para poder inyectar valores en los tests sin
  // mockear módulos.
  const accessToken = pickOption(options.accessToken, env.mpAccessToken);
  const frontendUrl = pickOption(options.frontendUrl, env.frontendUrl);
  const backendPublicUrl = pickOption(
    options.backendPublicUrl,
    env.backendPublicUrl,
  );
  const fetchImpl = pickOption(options.fetchImpl, globalThis.fetch);
  const timeoutMs = pickOption(options.timeoutMs, REQUEST_TIMEOUT_MS);

  if (typeof accessToken !== 'string' || accessToken.trim() === '') {
    throw new PaymentGatewayError('Falta configurar MP_ACCESS_TOKEN', {
      reason: 'missing_token',
    });
  }

  if (typeof frontendUrl !== 'string' || frontendUrl.trim() === '') {
    throw new PaymentGatewayError('Falta configurar FRONTEND_URL', {
      reason: 'missing_frontend_url',
    });
  }

  if (typeof fetchImpl !== 'function') {
    throw new PaymentGatewayError(
      'No hay una implementación de fetch disponible',
      { reason: 'missing_fetch' },
    );
  }

  validateTitle(title);

  let frontendIsLocal;

  try {
    frontendIsLocal = isLocalUrl(frontendUrl.trim());
  } catch {
    // No se loguea el valor de la variable.
    throw new PaymentGatewayError('La URL del frontend no es válida', {
      reason: 'invalid_frontend_url',
    });
  }

  const normalizedFrontendUrl = trimTrailingSlashes(frontendUrl.trim());
  const expirationDateFrom = toMercadoPagoDate(
    new Date(Date.now() - EXPIRATION_START_SKEW_MS),
  );

  const preference = {
    items: [
      {
        title,
        quantity: 1,
        currency_id: 'ARS',
        unit_price: parseAmount(amount),
      },
    ],
    external_reference: String(bookingId),
    expires: true,
    expiration_date_from: expirationDateFrom,
    expiration_date_to: toMercadoPagoDate(expiresAt),
    payment_methods: {
      // Pagos en efectivo (cupones) excluidos.
      excluded_payment_types: [{ id: 'ticket' }],
    },
    back_urls: {
      success: `${normalizedFrontendUrl}${BACK_URL_PATHS.success}`,
      pending: `${normalizedFrontendUrl}${BACK_URL_PATHS.pending}`,
      failure: `${normalizedFrontendUrl}${BACK_URL_PATHS.failure}`,
    },
  };

  // Verificado contra la sandbox: con back_urls locales y auto_return la API
  // responde 400. Las back_urls se envían siempre; auto_return solo si no es
  // local.
  if (!frontendIsLocal) {
    preference.auto_return = 'approved';
  }

  // El webhook lo crea la rama 4. Hasta entonces MercadoPago recibe un 404,
  // que no afecta la creación de la preferencia.
  if (typeof backendPublicUrl === 'string' && backendPublicUrl.trim() !== '') {
    const normalizedBackendUrl = trimTrailingSlashes(backendPublicUrl.trim());
    preference.notification_url = `${normalizedBackendUrl}/api/payments/webhook`;
  }

  let response;

  try {
    response = await fetchImpl(MP_PREFERENCES_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken.trim()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(preference),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const timedOut =
      error?.name === 'TimeoutError' || error?.name === 'AbortError';

    logGatewayFailure(
      'crear la preferencia de pago',
      timedOut ? 'timeout' : 'network_error',
    );

    throw new PaymentGatewayError(
      timedOut
        ? 'MercadoPago no respondió a tiempo'
        : 'No se pudo conectar con MercadoPago',
      { reason: timedOut ? 'timeout' : 'network_error' },
    );
  }

  if (!response.ok) {
    logGatewayFailure(
      'crear la preferencia de pago',
      'http_error',
      response.status,
    );

    throw new PaymentGatewayError(
      `MercadoPago respondió con estado ${response.status}`,
      { reason: 'http_error', httpStatus: response.status },
    );
  }

  let payload;

  try {
    payload = await response.json();
  } catch {
    logGatewayFailure(
      'crear la preferencia de pago',
      'invalid_response',
      response.status,
    );

    throw new PaymentGatewayError(
      'MercadoPago devolvió una respuesta inválida',
      { reason: 'invalid_response', httpStatus: response.status },
    );
  }

  const preferenceId = payload?.id;
  const paymentUrl = readPreferenceUrl(payload);

  if (
    typeof preferenceId !== 'string' ||
    preferenceId.trim() === '' ||
    paymentUrl === null
  ) {
    logGatewayFailure(
      'crear la preferencia de pago',
      'invalid_response',
      response.status,
    );

    throw new PaymentGatewayError(
      'MercadoPago devolvió una respuesta inválida',
      { reason: 'invalid_response', httpStatus: response.status },
    );
  }

  return { preferenceId, paymentUrl };
}

// Consulta el pago real a MercadoPago. El estado nunca se toma del aviso: el
// webhook usa este resultado para decidir. Devuelve solo los campos que
// necesita el service; el payload crudo no sale de este módulo.
// externalReference puede ser null: un pago sin referencia no es de Subi, así
// que no es un error de la respuesta y un reintento no lo arreglaría.
export async function getPaymentById(paymentId, options = {}) {
  // Se leen en cada llamada para poder inyectar valores en los tests sin
  // mockear módulos.
  const accessToken = pickOption(options.accessToken, env.mpAccessToken);
  const fetchImpl = pickOption(options.fetchImpl, globalThis.fetch);
  const timeoutMs = pickOption(options.timeoutMs, REQUEST_TIMEOUT_MS);

  if (typeof accessToken !== 'string' || accessToken.trim() === '') {
    throw new PaymentGatewayError('Falta configurar MP_ACCESS_TOKEN', {
      reason: 'missing_token',
    });
  }

  if (typeof fetchImpl !== 'function') {
    throw new PaymentGatewayError(
      'No hay una implementación de fetch disponible',
      { reason: 'missing_fetch' },
    );
  }

  let response;

  try {
    response = await fetchImpl(
      `${MP_PAYMENTS_URL}/${encodeURIComponent(paymentId)}`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken.trim()}`,
        },
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
  } catch (error) {
    const timedOut =
      error?.name === 'TimeoutError' || error?.name === 'AbortError';

    logGatewayFailure(
      'consultar el pago',
      timedOut ? 'timeout' : 'network_error',
    );

    throw new PaymentGatewayError(
      timedOut
        ? 'MercadoPago no respondió a tiempo'
        : 'No se pudo conectar con MercadoPago',
      { reason: timedOut ? 'timeout' : 'network_error' },
    );
  }

  // 404 se distingue del resto de los 4xx: el service decide si conviene
  // reintentar (por ejemplo, si el pago todavía no es consultable).
  if (response.status === 404) {
    logGatewayFailure('consultar el pago', 'not_found', 404);

    throw new PaymentGatewayError('MercadoPago no encontró el pago', {
      reason: 'not_found',
      httpStatus: 404,
    });
  }

  if (!response.ok) {
    logGatewayFailure('consultar el pago', 'http_error', response.status);

    throw new PaymentGatewayError(
      `MercadoPago respondió con estado ${response.status}`,
      { reason: 'http_error', httpStatus: response.status },
    );
  }

  let payload;

  try {
    payload = await response.json();
  } catch {
    logGatewayFailure('consultar el pago', 'invalid_response', response.status);

    throw new PaymentGatewayError(
      'MercadoPago devolvió una respuesta inválida',
      { reason: 'invalid_response', httpStatus: response.status },
    );
  }

  const status = payload?.status;
  const rawExternalReference = payload?.external_reference;
  const transactionAmount = payload?.transaction_amount;
  const currencyId = payload?.currency_id;

  const externalReferenceIsValid =
    rawExternalReference === undefined ||
    rawExternalReference === null ||
    typeof rawExternalReference === 'string';

  const externalReference =
    typeof rawExternalReference === 'string'
      ? rawExternalReference.trim() || null
      : null;

  const hasAmount =
    (typeof transactionAmount === 'number' &&
      Number.isFinite(transactionAmount)) ||
    (typeof transactionAmount === 'string' &&
      transactionAmount.trim() !== '');

  if (
    typeof status !== 'string' ||
    status.trim() === '' ||
    !externalReferenceIsValid ||
    !hasAmount ||
    typeof currencyId !== 'string' ||
    currencyId.trim() === ''
  ) {
    logGatewayFailure('consultar el pago', 'invalid_response', response.status);

    throw new PaymentGatewayError(
      'MercadoPago devolvió una respuesta inválida',
      { reason: 'invalid_response', httpStatus: response.status },
    );
  }

  return { status, externalReference, transactionAmount, currencyId };
}
