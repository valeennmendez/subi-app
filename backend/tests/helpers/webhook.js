import { createHmac } from 'node:crypto';
import { mock } from 'node:test';
import request from 'supertest';
import { TEST_WEBHOOK_SECRET } from '../setup.js';

// Este helper no importa src/ a propósito: los tests que necesitan borrar una
// variable de entorno cargan src/ con import dinámico, después de setup.js.

export const DEFAULT_REQUEST_ID = 'request-id-webhook-test';
export const DEFAULT_TS = '1750000000';

// Mismo manifiesto que arma el SDK instalado (utils/webhook, buildManifest):
// `request-id` se omite si no vino el header y el ';' final es obligatorio.
export function buildWebhookManifest({ dataId, requestId, ts }) {
  const parts = [];

  if (dataId) {
    parts.push(`id:${dataId}`);
  }

  if (requestId) {
    parts.push(`request-id:${requestId}`);
  }

  parts.push(`ts:${ts}`);

  return `${parts.join(';')};`;
}

export function signWebhook({
  dataId,
  requestId = DEFAULT_REQUEST_ID,
  ts = DEFAULT_TS,
  secret = TEST_WEBHOOK_SECRET,
} = {}) {
  const manifest = buildWebhookManifest({ dataId, requestId, ts });
  const hash = createHmac('sha256', secret).update(manifest).digest('hex');

  return { header: `ts=${ts},v1=${hash}`, manifest, hash };
}

// Cuerpo tal como lo manda el sandbox. El servicio no lo usa, pero el test
// reproduce el aviso real.
export function webhookBody(dataId) {
  return {
    action: 'payment.updated',
    api_version: 'v1',
    data: { id: dataId },
    type: 'payment',
    live_mode: false,
    id: 123456789,
    user_id: 987654321,
  };
}

// `signature: undefined` arma una firma válida para los datos enviados, `null`
// omite el header y un string se envía tal cual. `type: null` omite la query.
export function sendWebhook(app, options = {}) {
  const {
    dataId,
    type = 'payment',
    requestId = DEFAULT_REQUEST_ID,
    ts = DEFAULT_TS,
    body,
    path = '/api/payments/webhook',
  } = options;

  const signature =
    'signature' in options
      ? options.signature
      : signWebhook({ dataId, requestId, ts }).header;

  let target = path;

  if (dataId !== undefined) {
    target += `${target.includes('?') ? '&' : '?'}data.id=${encodeURIComponent(dataId)}`;
  }

  if (type !== null && type !== undefined) {
    target += `${target.includes('?') ? '&' : '?'}type=${encodeURIComponent(type)}`;
  }

  let test = request(app).post(target);

  if (signature !== null && signature !== undefined) {
    test = test.set('x-signature', signature);
  }

  if (requestId !== null && requestId !== undefined) {
    test = test.set('x-request-id', requestId);
  }

  return test.send(body ?? webhookBody(dataId));
}

// Espía los tres niveles de console. Quien lo use debe llamar a restore() o
// confiar en el mock.restoreAll() del afterEach del archivo.
export function captureLogs() {
  const entries = [];
  const spies = ['log', 'warn', 'error'].map((level) =>
    mock.method(console, level, (...args) => {
      entries.push({ level, args });
    }),
  );

  function entriesWithMessage(message) {
    return entries.filter((entry) => entry.args[0] === message);
  }

  return {
    entries,
    warnings(message = 'Webhook de pago: firma inválida') {
      return entriesWithMessage(message).map((entry) => entry.args[1] ?? {});
    },
    outcomes() {
      return entriesWithMessage('Webhook de pago:').map(
        (entry) => entry.args[1]?.outcome,
      );
    },
    serialized() {
      return JSON.stringify(entries.map(({ level, args }) => [level, ...args]));
    },
    restore() {
      for (const spy of spies) {
        spy.mock.restore();
      }
    },
  };
}
