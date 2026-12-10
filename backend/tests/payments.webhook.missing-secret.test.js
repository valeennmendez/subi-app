// Archivo aislado a propósito: `env` se congela al importarse y no se puede
// modificar desde un test. node:test ejecuta cada archivo en su propio
// proceso, así que acá se borra el secreto ANTES de cargar src/. Al quedar la
// variable presente pero vacía, dotenv no la completa desde backend/.env.
import './setup.js';
import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import request from 'supertest';
import { captureLogs, signWebhook } from './helpers/webhook.js';

process.env.MP_WEBHOOK_SECRET = '';

const { app } = await import('../src/app.js');

const PAYMENT_ID = '1234567890';
const UNAVAILABLE_MESSAGE = 'Webhook no disponible';

describe('POST /api/payments/webhook: sin MP_WEBHOOK_SECRET', () => {
  it('responde 503 y no consulta a MercadoPago', async () => {
    const signature = signWebhook({ dataId: PAYMENT_ID });
    let fetchCalls = 0;

    mock.method(globalThis, 'fetch', async () => {
      fetchCalls += 1;
      throw new Error('no debería llamarse a fetch');
    });

    const logs = captureLogs();
    let response;

    try {
      response = await request(app)
        .post(`/api/payments/webhook?data.id=${PAYMENT_ID}&type=payment`)
        .set('x-signature', signature.header)
        .set('x-request-id', 'request-id-sin-secreto')
        .send({});
    } finally {
      logs.restore();
      mock.restoreAll();
    }

    assert.equal(response.status, 503);
    assert.deepEqual(response.body, { error: UNAVAILABLE_MESSAGE });
    assert.equal(fetchCalls, 0);

    const errorMessages = logs.entries
      .filter((entry) => entry.level === 'error')
      .map((entry) => entry.args[0]);

    assert.ok(
      errorMessages.some(
        (message) =>
          typeof message === 'string' && message.includes('MP_WEBHOOK_SECRET'),
      ),
      'el log debe nombrar la variable que falta',
    );

    const serialized = logs.serialized();

    assert.equal(serialized.includes(signature.hash), false);
    assert.equal(JSON.stringify(response.body).includes(signature.hash), false);
  });
});
