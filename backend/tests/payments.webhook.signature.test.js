import { TEST_WEBHOOK_SECRET } from './setup.js';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { app } from '../src/app.js';
import {
  captureLogs,
  DEFAULT_REQUEST_ID,
  DEFAULT_TS,
  sendWebhook,
  signWebhook,
} from './helpers/webhook.js';

const PAYMENT_ID = '1234567890';
const OTHER_PAYMENT_ID = '9876543210';
const WEBHOOK_PATH = '/api/payments/webhook';
const INVALID_SIGNATURE_MESSAGE = 'Firma del webhook inválida';
const INVALID_SIGNATURE_LOG = 'Webhook de pago: firma inválida';

// Se reemplaza en cada test: la mayoría verifica que NUNCA se llame.
let fetchCalls;

function installFetchStub() {
  fetchCalls = [];

  mock.method(globalThis, 'fetch', async (url, init) => {
    fetchCalls.push({ url, init });

    return new Response(
      JSON.stringify({
        id: PAYMENT_ID,
        status: 'rejected',
        external_reference: '11111111-1111-4111-8111-111111111111',
        transaction_amount: 100,
        currency_id: 'ARS',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  });
}

describe('POST /api/payments/webhook: validación de firma', () => {
  beforeEach(installFetchStub);
  afterEach(() => mock.restoreAll());

  it('responde 401 si falta el header x-signature', async () => {
    const response = await sendWebhook(app, {
      dataId: PAYMENT_ID,
      signature: null,
    });

    assert.equal(response.status, 401);
    assert.deepEqual(response.body, { error: INVALID_SIGNATURE_MESSAGE });
    assert.equal(fetchCalls.length, 0);
  });

  const INVALID_SIGNATURES = [
    {
      name: 'vacío',
      header: '   ',
      reason: 'MissingSignatureHeader',
    },
    {
      name: 'sin formato',
      header: 'sin-formato',
      reason: 'MalformedSignatureHeader',
    },
    {
      name: 'sin ts',
      header: 'v1=deadbeef',
      reason: 'MissingTimestamp',
    },
    {
      name: 'con ts no numérico',
      header: 'ts=abc,v1=deadbeef',
      reason: 'MalformedSignatureHeader',
    },
    {
      name: 'sin hash',
      header: `ts=${DEFAULT_TS}`,
      reason: 'MissingHash',
    },
    {
      name: 'con hash incorrecto',
      header: `ts=${DEFAULT_TS},v1=${'0'.repeat(64)}`,
      reason: 'SignatureMismatch',
    },
  ];

  for (const { name, header, reason } of INVALID_SIGNATURES) {
    it(`responde 401 con x-signature ${name} y no consulta a MercadoPago`, async () => {
      const logs = captureLogs();
      let response;

      try {
        response = await sendWebhook(app, {
          dataId: PAYMENT_ID,
          signature: header,
        });
      } finally {
        logs.restore();
      }

      assert.equal(response.status, 401);
      assert.deepEqual(response.body, { error: INVALID_SIGNATURE_MESSAGE });
      assert.equal(fetchCalls.length, 0);

      // La razón viene del validador real del SDK, no de un mock.
      const warnings = logs.warnings(INVALID_SIGNATURE_LOG);

      assert.equal(warnings.length, 1);
      assert.equal(warnings[0].reason, reason);
    });
  }

  it('responde 401 si falta data.id y no consulta a MercadoPago', async () => {
    const logs = captureLogs();
    let response;

    try {
      response = await sendWebhook(app, { dataId: undefined });
    } finally {
      logs.restore();
    }

    assert.equal(response.status, 401);
    assert.deepEqual(response.body, { error: INVALID_SIGNATURE_MESSAGE });
    assert.equal(fetchCalls.length, 0);
    assert.equal(
      logs.warnings('Webhook de pago: aviso sin data.id válido').length,
      1,
    );
  });

  it('responde 401 con data.id vacío', async () => {
    const response = await sendWebhook(app, { dataId: '' });

    assert.equal(response.status, 401);
    assert.equal(fetchCalls.length, 0);
  });

  it('responde 401 con data.id repetido (arreglo en la query)', async () => {
    const response = await sendWebhook(app, {
      path: `${WEBHOOK_PATH}?data.id=${PAYMENT_ID}&data.id=${OTHER_PAYMENT_ID}`,
    });

    assert.equal(response.status, 401);
    assert.equal(fetchCalls.length, 0);
  });

  it('responde 401 con un data.id de más de 100 caracteres', async () => {
    const response = await sendWebhook(app, { dataId: 'a'.repeat(101) });

    assert.equal(response.status, 401);
    assert.equal(fetchCalls.length, 0);
  });

  it('acepta un data.id de exactamente 100 caracteres', async () => {
    const response = await sendWebhook(app, { dataId: 'a'.repeat(100) });

    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { received: true });
    assert.equal(fetchCalls.length, 1);
  });

  it('responde 401 si la firma es válida para otro data.id', async () => {
    const signature = signWebhook({
      dataId: OTHER_PAYMENT_ID,
      requestId: DEFAULT_REQUEST_ID,
      ts: DEFAULT_TS,
    });

    const response = await sendWebhook(app, {
      dataId: PAYMENT_ID,
      signature: signature.header,
    });

    assert.equal(response.status, 401);
    assert.equal(fetchCalls.length, 0);
  });

  it('responde 401 si la firma es válida para otro x-request-id', async () => {
    const signature = signWebhook({
      dataId: PAYMENT_ID,
      requestId: 'otro-request-id',
      ts: DEFAULT_TS,
    });

    const response = await sendWebhook(app, {
      dataId: PAYMENT_ID,
      signature: signature.header,
    });

    assert.equal(response.status, 401);
    assert.equal(fetchCalls.length, 0);
  });

  it('responde 401 si la firma se hizo con x-request-id pero el header no vino', async () => {
    const signature = signWebhook({
      dataId: PAYMENT_ID,
      requestId: DEFAULT_REQUEST_ID,
      ts: DEFAULT_TS,
    });

    const response = await sendWebhook(app, {
      dataId: PAYMENT_ID,
      requestId: null,
      signature: signature.header,
    });

    assert.equal(response.status, 401);
    assert.equal(fetchCalls.length, 0);
  });

  it('acepta una firma calculada sin x-request-id en ambos lados', async () => {
    const signature = signWebhook({
      dataId: PAYMENT_ID,
      requestId: null,
      ts: DEFAULT_TS,
    });

    const response = await sendWebhook(app, {
      dataId: PAYMENT_ID,
      type: 'merchant_order',
      requestId: null,
      signature: signature.header,
    });

    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { received: true });
    assert.equal(fetchCalls.length, 0);
  });

  it('acepta una firma válida con ts de 10 dígitos y consulta el pago', async () => {
    const logs = captureLogs();
    let response;

    try {
      response = await sendWebhook(app, { dataId: PAYMENT_ID });
    } finally {
      logs.restore();
    }

    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { received: true });
    assert.equal(fetchCalls.length, 1);
    assert.ok(fetchCalls[0].url.endsWith(`/v1/payments/${PAYMENT_ID}`));
    assert.deepEqual(logs.outcomes(), ['pago_no_aprobado']);
  });

  // Decisión del proyecto: no hay ventana de tolerancia sobre `ts`.
  it('acepta una firma válida con un ts viejo', async () => {
    const oldTs = '1600000000';

    const response = await sendWebhook(app, {
      dataId: PAYMENT_ID,
      ts: oldTs,
      signature: signWebhook({ dataId: PAYMENT_ID, ts: oldTs }).header,
    });

    assert.equal(response.status, 200);
    assert.equal(fetchCalls.length, 1);
  });

  it('responde 200 sin consultar a MercadoPago si el type no es payment', async () => {
    const logs = captureLogs();
    let response;

    try {
      response = await sendWebhook(app, {
        dataId: PAYMENT_ID,
        type: 'merchant_order',
      });
    } finally {
      logs.restore();
    }

    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { received: true });
    assert.equal(fetchCalls.length, 0);
    assert.deepEqual(logs.outcomes(), ['tipo_ignorado']);
  });

  it('responde 200 sin consultar a MercadoPago si falta el type', async () => {
    const logs = captureLogs();
    let response;

    try {
      response = await sendWebhook(app, { dataId: PAYMENT_ID, type: null });
    } finally {
      logs.restore();
    }

    assert.equal(response.status, 200);
    assert.equal(fetchCalls.length, 0);
    assert.deepEqual(logs.outcomes(), ['tipo_ignorado']);
  });

  it('no expone la firma, el secreto ni el token en la respuesta ni en los logs', async () => {
    const signature = signWebhook({ dataId: PAYMENT_ID });
    const logs = captureLogs();
    let response;

    try {
      response = await sendWebhook(app, {
        dataId: PAYMENT_ID,
        signature: signature.header,
      });
    } finally {
      logs.restore();
    }

    assert.equal(response.status, 200);
    assert.deepEqual(logs.outcomes(), ['pago_no_aprobado']);

    const serializedLogs = logs.serialized();
    const serializedResponse = JSON.stringify(response.body);
    const forbiddenValues = [
      signature.header,
      signature.hash,
      TEST_WEBHOOK_SECRET,
      'test-access-token',
      PAYMENT_ID,
    ];

    for (const value of forbiddenValues) {
      assert.equal(
        serializedLogs.includes(value),
        false,
        `los logs no deben contener ${value}`,
      );
      assert.equal(
        serializedResponse.includes(value),
        false,
        `la respuesta no debe contener ${value}`,
      );
    }
  });
});
