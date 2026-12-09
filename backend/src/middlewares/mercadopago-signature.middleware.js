import mercadopago from 'mercadopago';
import { env } from '../config/env.js';
import { AppError } from '../errors/AppError.js';

const { InvalidWebhookSignatureError, WebhookSignatureValidator } = mercadopago;

// MercadoPago usa ids de pago cortos. El tope solo descarta valores absurdos:
// no se restringe el formato porque no está verificado que siempre sea numérico.
const MAX_PAYMENT_ID_LENGTH = 100;

// Los logs previos a validar la firma usan un header sin autenticar: se acota
// para que un valor enorme no ensucie los logs.
const MAX_LOGGED_REQUEST_ID_LENGTH = 100;

function readDataId(query) {
  // Express 5 usa el parser simple: `data.id` queda como clave plana. El
  // respaldo cubre un parser extendido, que la anidaría en `data`.
  const value = query?.['data.id'] ?? query?.data?.id;

  if (typeof value !== 'string') {
    return null;
  }

  const paymentId = value.trim();

  if (paymentId === '' || paymentId.length > MAX_PAYMENT_ID_LENGTH) {
    return null;
  }

  return paymentId;
}

// La firma se valida antes de mirar el tipo de aviso o tocar la base. Un aviso
// sin firma válida nunca llega al controller.
export function verifyMercadoPagoSignature(req, _res, next) {
  if (!env.mpWebhookSecret) {
    console.error(
      'Webhook de pago: falta configurar MP_WEBHOOK_SECRET; se rechaza el aviso',
    );

    return next(new AppError(503, 'Webhook no disponible'));
  }

  const requestId = req.get('x-request-id')?.trim() || null;
  const loggedRequestId =
    requestId === null
      ? null
      : requestId.slice(0, MAX_LOGGED_REQUEST_ID_LENGTH);
  const paymentId = readDataId(req.query);

  if (paymentId === null) {
    // Caso típico: un aviso viejo por IPN, que no trae data.id y no se puede
    // validar con el secreto del webhook.
    console.warn('Webhook de pago: aviso sin data.id válido', {
      requestId: loggedRequestId,
    });

    return next(new AppError(401, 'Firma del webhook inválida'));
  }

  try {
    WebhookSignatureValidator.validate({
      xSignature: req.get('x-signature'),
      xRequestId: requestId ?? undefined,
      dataId: paymentId,
      secret: env.mpWebhookSecret,
      // Sin toleranceSeconds a propósito: no hay ventana de tolerancia sobre
      // `ts`. Se mitiga consultando siempre el pago real y confirmando de forma
      // condicional, con `payment_id` UNIQUE.
    });
  } catch (error) {
    if (error instanceof InvalidWebhookSignatureError) {
      console.warn('Webhook de pago: firma inválida', {
        reason: error.reason ?? null,
        requestId: loggedRequestId,
      });

      return next(new AppError(401, 'Firma del webhook inválida'));
    }

    throw error;
  }

  const type = typeof req.query?.type === 'string' ? req.query.type : null;

  req.webhook = { paymentId, type, requestId };

  return next();
}
