// Archivo aislado a propósito: env se congela al importarse y no se puede
// modificar desde un test. setup.js define un token ficticio; acá se vacía
// ANTES de cargar src/ para que getPaymentById falle con missing_token. Como la
// variable queda presente pero vacía, dotenv no la completa desde backend/.env.
// No se importa payment-flow.js: carga app de forma estática y el env quedaría
// congelado con el token.
import './setup.js';
import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import {
  DEFAULT_REQUEST_ID,
  captureLogs,
  sendWebhook,
} from './helpers/webhook.js';

process.env.MP_ACCESS_TOKEN = '';

const { app } = await import('../src/app.js');

const PAYMENT_ID = '1234567890';
const WEBHOOK_UNAVAILABLE_MESSAGE = 'Webhook no disponible';
const SERVICE_ERROR_MESSAGE = 'Error al procesar el webhook de pago:';

describe('POST /api/payments/webhook: sin MP_ACCESS_TOKEN', () => {
  it('responde 503, no consulta a MercadoPago y loguea missing_token', async () => {
    let fetchCalls = 0;

    mock.method(globalThis, 'fetch', async () => {
      fetchCalls += 1;
      throw new Error('no debería llamarse a fetch');
    });

    const logs = captureLogs();
    let response;

    try {
      response = await sendWebhook(app, { dataId: PAYMENT_ID });
    } finally {
      logs.restore();
      mock.restoreAll();
    }

    assert.equal(response.status, 503);
    assert.deepEqual(response.body, { error: WEBHOOK_UNAVAILABLE_MESSAGE });
    assert.equal(fetchCalls, 0);

    // Se filtra por mensaje: el manejador de errores también podría loguear
    // los 5xx y no se quiere depender de eso.
    const serviceErrors = logs.entries.filter(
      (entry) =>
        entry.level === 'error' && entry.args[0] === SERVICE_ERROR_MESSAGE,
    );

    assert.equal(serviceErrors.length, 1);

    const details = serviceErrors[0].args[1];

    assert.equal(details.reason, 'missing_token');
    assert.equal(details.requestId, DEFAULT_REQUEST_ID);
  });
});
