import { withTransaction } from '../config/db.js';
import { AppError } from '../errors/AppError.js';
import {
  confirmBookingPayment,
  findBookingForPaymentForUpdate,
  savePaymentIdOnExpiredBooking,
} from '../repositories/booking.repository.js';
import { isUuid } from '../utils/uuid.js';
import { getPaymentById, PaymentGatewayError } from './mercadopago.gateway.js';

const ARS_CURRENCY = 'ARS';
const UNIQUE_VIOLATION = '23505';

// Nombre real del índice único parcial de payment_id (database/004_bookings.sql).
const PAYMENT_ID_UNIQUE_INDEX = 'bookings_payment_id_unique';

// Un type o un requestId enorme no debe ensuciar los logs.
const MAX_LOGGED_VALUE_LENGTH = 100;

// Fallas de conexión a PostgreSQL: se responden 503 para que MercadoPago
// reintente más tarde.
const CONNECTION_ERROR_CODES = new Set([
  '08000',
  '08003',
  '08006',
  '53300',
  '57P01',
  '57P02',
  '57P03',
  'ECONNREFUSED',
  'ETIMEDOUT',
]);

const PAYMENT_CHECK_UNAVAILABLE_MESSAGE =
  'No pudimos verificar el pago con MercadoPago';
const WEBHOOK_UNAVAILABLE_MESSAGE = 'Webhook no disponible';

// Se comparan montos como centavos enteros construidos a partir de los
// dígitos: nunca se multiplica un flotante por 100. Acepta 1500, 1500.5 y
// "1500.50"; cualquier otra forma no es comparable.
const AMOUNT_PATTERN = /^(\d+)(?:\.(\d{1,2}))?$/;

function amountToCents(value) {
  const text = typeof value === 'number' ? String(value) : value;

  if (typeof text !== 'string') {
    return null;
  }

  const match = AMOUNT_PATTERN.exec(text.trim());

  if (match === null) {
    return null;
  }

  const cents = Number(`${match[1]}${(match[2] ?? '').padEnd(2, '0')}`);

  return Number.isSafeInteger(cents) ? cents : null;
}

function truncate(value) {
  if (typeof value !== 'string') {
    return null;
  }

  return value.slice(0, MAX_LOGGED_VALUE_LENGTH);
}

// Los errores de conexión del pool pueden venir envueltos en un AggregateError.
function getErrorCode(error) {
  if (typeof error?.code === 'string') {
    return error.code;
  }

  const firstError = Array.isArray(error?.errors) ? error.errors[0] : null;

  return typeof firstError?.code === 'string' ? firstError.code : null;
}

function isConnectionError(error) {
  return CONNECTION_ERROR_CODES.has(getErrorCode(error));
}

// Solo se loguea el resultado: nunca el pago, el monto ni ids de pago o de
// reserva. El requestId ya viene autenticado por el middleware de firma.
function logResult({ outcome, level }, requestId, extra = {}) {
  const entry = { outcome, requestId, ...extra };

  if (level === 'warn') {
    console.warn('Webhook de pago:', entry);
  } else {
    console.log('Webhook de pago:', entry);
  }

  return { outcome };
}

function logServiceError({ name, reason, httpStatus }, requestId) {
  console.error('Error al procesar el webhook de pago:', {
    name,
    reason,
    httpStatus: httpStatus ?? null,
    requestId,
  });
}

// Devuelve el resultado a loguear (200 sin actuar) o lanza el AppError que
// corresponde. 502 hace que MercadoPago reintente; 503 señala un problema de
// configuración o infraestructura propia.
function handleGatewayError(error, requestId) {
  const httpStatus = error.httpStatus ?? null;

  if (error.reason === 'missing_token') {
    logServiceError(error, requestId);
    throw new AppError(503, WEBHOOK_UNAVAILABLE_MESSAGE);
  }

  if (error.reason === 'missing_fetch') {
    logServiceError(error, requestId);
    throw new AppError(500, 'Error interno del servidor');
  }

  if (error.reason === 'http_error') {
    if (httpStatus === 401 || httpStatus === 403) {
      logServiceError(error, requestId);
      throw new AppError(503, WEBHOOK_UNAVAILABLE_MESSAGE);
    }

    if (
      httpStatus === 404 ||
      httpStatus === 429 ||
      (typeof httpStatus === 'number' && httpStatus >= 500)
    ) {
      logServiceError(error, requestId);
      throw new AppError(502, PAYMENT_CHECK_UNAVAILABLE_MESSAGE);
    }

    // 400, 422 y otros 4xx no listados: un reintento no lo arreglaría.
    return logResult({ outcome: 'respuesta_mp_ignorada' }, requestId);
  }

  // not_found, timeout, network_error, invalid_response y cualquier otro
  // fallo técnico del gateway.
  logServiceError(error, requestId);
  throw new AppError(502, PAYMENT_CHECK_UNAVAILABLE_MESSAGE);
}

// Corre dentro de una transacción con la fila del booking bloqueada: no hace
// llamadas de red y no toca trips.
async function decideBookingConfirmation(
  client,
  { externalReference, payment, paymentId, requestId },
) {
  // El orden de bloqueo del proyecto es trips antes que bookings: el webhook
  // no pide trips.
  const booking = await findBookingForPaymentForUpdate(
    client,
    externalReference,
  );

  if (!booking) {
    return { outcome: 'booking_inexistente', level: 'info' };
  }

  if (payment.currencyId.trim() !== ARS_CURRENCY) {
    return { outcome: 'moneda_distinta', level: 'info' };
  }

  const paidCents = amountToCents(payment.transactionAmount);
  const depositCents = amountToCents(booking.deposit_amount);

  if (paidCents === null || depositCents === null) {
    return { outcome: 'monto_invalido', level: 'info' };
  }

  if (paidCents !== depositCents) {
    return { outcome: 'monto_distinto', level: 'info' };
  }

  switch (booking.status) {
    case 'pending': {
      // Aunque expires_at ya haya pasado, si nadie ejecutó el barrido el
      // asiento nunca se liberó: el pago se confirma igual.
      const confirmed = await confirmBookingPayment(
        client,
        booking.id,
        paymentId,
      );

      if (!confirmed) {
        // Con la fila bloqueada la condición status = 'pending' debería
        // cumplirse siempre: si no, es un bug.
        logServiceError(
          {
            name: 'InconsistentBookingError',
            reason: 'pending_no_confirmado',
            httpStatus: 500,
          },
          requestId,
        );

        throw new AppError(500, 'Error interno del servidor');
      }

      return { outcome: 'confirmado', level: 'info' };
    }

    case 'confirmed':
      if (booking.payment_id === paymentId) {
        return { outcome: 'duplicado', level: 'info' };
      }

      // Posible doble cobro: se resuelve a mano.
      return { outcome: 'confirmado_con_otro_pago', level: 'warn' };

    case 'expired': {
      // Reintento legítimo del mismo aviso: no hace falta volver a escribir.
      if (booking.payment_id === paymentId) {
        return { outcome: 'vencida_duplicado', level: 'info' };
      }

      // Ya tenía otro pago guardado: se resuelve a mano.
      if (booking.payment_id !== null) {
        return { outcome: 'vencida_pago_ya_guardado', level: 'warn' };
      }

      const saved = await savePaymentIdOnExpiredBooking(
        client,
        booking.id,
        paymentId,
      );

      if (!saved) {
        // Con la fila bloqueada no debería pasar.
        return { outcome: 'vencida_pago_ya_guardado', level: 'warn' };
      }

      return { outcome: 'vencida_pago_guardado', level: 'info' };
    }

    case 'cancelled_by_passenger':
      // Pendiente de la fase 6: no se guarda el payment_id.
      return { outcome: 'cancelada_por_pasajero', level: 'info' };

    default:
      throw new Error('Estado de reserva desconocido al procesar el pago');
  }
}

export async function processPaymentWebhook({ paymentId, type, requestId }) {
  const loggedRequestId = truncate(requestId);

  if (type !== 'payment') {
    return logResult({ outcome: 'tipo_ignorado' }, loggedRequestId, {
      type: truncate(type),
    });
  }

  // El pago real se consulta antes de abrir la transacción: ninguna llamada
  // externa queda dentro.
  let payment;

  try {
    payment = await getPaymentById(paymentId);
  } catch (error) {
    if (!(error instanceof PaymentGatewayError)) {
      throw error;
    }

    return handleGatewayError(error, loggedRequestId);
  }

  if (payment.status !== 'approved') {
    return logResult({ outcome: 'pago_no_aprobado' }, loggedRequestId);
  }

  if (!isUuid(payment.externalReference)) {
    return logResult({ outcome: 'referencia_invalida' }, loggedRequestId);
  }

  let result;

  try {
    result = await withTransaction((client) =>
      decideBookingConfirmation(client, {
        externalReference: payment.externalReference,
        payment,
        paymentId,
        requestId: loggedRequestId,
      }),
    );
  } catch (error) {
    // La violación UNIQUE se captura después del ROLLBACK: dentro del
    // callback la transacción ya quedaría abortada.
    if (
      error.code === UNIQUE_VIOLATION &&
      error.constraint === PAYMENT_ID_UNIQUE_INDEX
    ) {
      return logResult(
        { outcome: 'payment_id_en_uso', level: 'warn' },
        loggedRequestId,
      );
    }

    if (isConnectionError(error)) {
      logServiceError(
        { name: error.name, reason: 'db_connection', httpStatus: 503 },
        loggedRequestId,
      );

      throw new AppError(503, WEBHOOK_UNAVAILABLE_MESSAGE);
    }

    throw error;
  }

  return logResult(result, loggedRequestId);
}
