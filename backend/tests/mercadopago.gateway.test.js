import './setup.js';
import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import { env } from '../src/config/env.js';
import {
  createPaymentPreference,
  getPaymentById,
  MAX_ITEM_TITLE_LENGTH,
  PaymentGatewayError,
} from '../src/services/mercadopago.gateway.js';

const ACCESS_TOKEN = 'TEST-TOKEN-SECRETO-123';
// URL pública para el caso que verifica el cuerpo exacto: con una URL local
// MercadoPago no acepta auto_return.
const FRONTEND_URL = 'https://subi.example.com';
const PREFERENCE_ID = '202809963-920c288b-4ebb-40be-966f-700250fa5370';
const INIT_POINT = `https://www.mercadopago.com/mla/checkout/start?pref_id=${PREFERENCE_ID}`;
const SANDBOX_INIT_POINT = `https://sandbox.mercadopago.com/mla/checkout/pay?pref_id=${PREFERENCE_ID}`;
const PAYMENTS_URL = 'https://api.mercadopago.com/v1/payments';
const PAYMENT_ID = '1234567890';

// 02:30 UTC del 1 de enero: con offset -03:00 cae el 31 de diciembre a las
// 23:30. Sirve para comprobar que la conversión preserva el instante.
const EXPIRES_AT = new Date('2030-01-01T02:30:00.000Z');
const EXPECTED_EXPIRATION_DATE_TO = '2029-12-31T23:30:00.000-03:00';

const INPUT = {
  bookingId: '11111111-1111-4111-8111-111111111111',
  title: 'Seña: Rosario → Córdoba',
  amount: '1800.15',
  expiresAt: EXPIRES_AT,
};

function jsonResponse(payload, status = 201) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function successResponse() {
  return jsonResponse({
    id: PREFERENCE_ID,
    init_point: INIT_POINT,
    sandbox_init_point: SANDBOX_INIT_POINT,
  });
}

// Registra cada llamada y delega en el handler: los tests del gateway nunca
// tocan la red porque fetchImpl se inyecta.
function createFetchStub(handler) {
  const calls = [];

  async function fetchImpl(url, init) {
    calls.push({ url, init });
    return handler(url, init);
  }

  return { fetchImpl, calls };
}

function buildOptions(fetchImpl, overrides = {}) {
  return {
    accessToken: ACCESS_TOKEN,
    frontendUrl: FRONTEND_URL,
    backendPublicUrl: undefined,
    fetchImpl,
    timeoutMs: 1000,
    ...overrides,
  };
}

// getPaymentById solo lee estas tres opciones: no se reutiliza buildOptions
// para no arrastrar frontendUrl ni backendPublicUrl.
function buildPaymentOptions(fetchImpl, overrides = {}) {
  return {
    accessToken: ACCESS_TOKEN,
    fetchImpl,
    timeoutMs: 1000,
    ...overrides,
  };
}

function paymentPayload(overrides = {}) {
  return {
    status: 'approved',
    external_reference: INPUT.bookingId,
    transaction_amount: 1800.15,
    currency_id: 'ARS',
    ...overrides,
  };
}

// jsonResponse usa 201 por defecto (preferencias); la consulta de pagos
// responde 200.
function paymentResponse(payload, status = 200) {
  return jsonResponse(payload, status);
}

function paymentWithout(field) {
  const payload = paymentPayload();

  delete payload[field];

  return payload;
}

async function assertGatewayError(promise, { reason, httpStatus } = {}) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof PaymentGatewayError);
    assert.equal(error.reason, reason);

    if (httpStatus !== undefined) {
      assert.equal(error.httpStatus, httpStatus);
    }

    return true;
  });
}

describe('createPaymentPreference', () => {
  it('envía exactamente el cuerpo diseñado y el encabezado de autorización', async () => {
    const stub = createFetchStub(successResponse);

    await createPaymentPreference(INPUT, buildOptions(stub.fetchImpl));

    assert.equal(stub.calls.length, 1);

    const { url, init } = stub.calls[0];

    assert.equal(url, 'https://api.mercadopago.com/checkout/preferences');
    assert.equal(init.method, 'POST');
    assert.equal(init.headers.Authorization, `Bearer ${ACCESS_TOKEN}`);
    assert.equal(init.headers['Content-Type'], 'application/json');

    const body = JSON.parse(init.body);

    assert.deepEqual(Object.keys(body).sort(), [
      'auto_return',
      'back_urls',
      'expiration_date_from',
      'expiration_date_to',
      'expires',
      'external_reference',
      'items',
      'payment_methods',
    ]);

    assert.deepEqual(body.items, [
      {
        title: 'Seña: Rosario → Córdoba',
        quantity: 1,
        currency_id: 'ARS',
        unit_price: 1800.15,
      },
    ]);
    assert.equal(typeof body.items[0].unit_price, 'number');
    assert.equal(body.external_reference, INPUT.bookingId);
    assert.equal(body.expires, true);
    assert.deepEqual(body.payment_methods, {
      excluded_payment_types: [{ id: 'ticket' }],
    });
    assert.deepEqual(body.back_urls, {
      success: 'https://subi.example.com/reservas/pago/exito',
      pending: 'https://subi.example.com/reservas/pago/pendiente',
      failure: 'https://subi.example.com/reservas/pago/error',
    });
    assert.equal(body.auto_return, 'approved');
    assert.equal('notification_url' in body, false);

    // El instante se preserva y el offset queda explícito.
    assert.equal(body.expiration_date_to, EXPECTED_EXPIRATION_DATE_TO);
    assert.equal(
      Date.parse(body.expiration_date_to),
      INPUT.expiresAt.getTime(),
    );

    assert.match(
      body.expiration_date_from,
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}-03:00$/,
    );
  });

  it('arranca la vigencia un minuto antes de ahora', async () => {
    const stub = createFetchStub(successResponse);
    const before = Date.now();

    await createPaymentPreference(INPUT, buildOptions(stub.fetchImpl));

    const after = Date.now();
    const body = JSON.parse(stub.calls[0].init.body);
    const expirationFrom = Date.parse(body.expiration_date_from);
    const tolerance = 2000;

    assert.ok(
      expirationFrom >= before - 60_000 - tolerance,
      `expiration_date_from (${expirationFrom}) es anterior a ahora - 1 minuto`,
    );
    assert.ok(
      expirationFrom <= after - 60_000 + tolerance,
      `expiration_date_from (${expirationFrom}) es posterior a ahora - 1 minuto`,
    );
  });

  it('normaliza la barra final de FRONTEND_URL al armar las back_urls', async () => {
    const stub = createFetchStub(successResponse);

    await createPaymentPreference(
      INPUT,
      buildOptions(stub.fetchImpl, { frontendUrl: 'http://localhost:5173/' }),
    );

    const body = JSON.parse(stub.calls[0].init.body);

    assert.equal(
      body.back_urls.success,
      'http://localhost:5173/reservas/pago/exito',
    );
  });

  const AUTO_RETURN_CASES = [
    { frontendUrl: 'https://subi.example.com', autoReturn: true },
    { frontendUrl: 'http://localhost:5173', autoReturn: false },
    { frontendUrl: 'http://mi-app.localhost:5173', autoReturn: false },
    { frontendUrl: 'http://127.0.0.1:5173', autoReturn: false },
    { frontendUrl: 'http://[::1]:5173', autoReturn: false },
    { frontendUrl: 'http://0.0.0.0:5173', autoReturn: false },
    { frontendUrl: 'http://192.168.1.10:5173', autoReturn: true },
  ];

  for (const { frontendUrl, autoReturn } of AUTO_RETURN_CASES) {
    it(`envía auto_return solo con URLs no locales (${frontendUrl})`, async () => {
      const stub = createFetchStub(successResponse);

      await createPaymentPreference(
        INPUT,
        buildOptions(stub.fetchImpl, { frontendUrl }),
      );

      const body = JSON.parse(stub.calls[0].init.body);

      assert.equal('auto_return' in body, autoReturn);
      assert.equal(
        body.back_urls.success,
        `${frontendUrl}/reservas/pago/exito`,
      );
      assert.equal(
        body.back_urls.pending,
        `${frontendUrl}/reservas/pago/pendiente`,
      );
      assert.equal(
        body.back_urls.failure,
        `${frontendUrl}/reservas/pago/error`,
      );

      if (autoReturn) {
        assert.equal(body.auto_return, 'approved');
      }
    });
  }

  it('lanza PaymentGatewayError si FRONTEND_URL no es una URL válida', async () => {
    const stub = createFetchStub(successResponse);
    const consoleError = mock.method(console, 'error', () => {});

    try {
      await assert.rejects(
        createPaymentPreference(
          INPUT,
          buildOptions(stub.fetchImpl, { frontendUrl: 'no-es-una-url' }),
        ),
        (error) => {
          assert.ok(error instanceof PaymentGatewayError);
          assert.equal(error.reason, 'invalid_frontend_url');
          assert.equal(error.message.includes('no-es-una-url'), false);
          return true;
        },
      );

      assert.equal(stub.calls.length, 0);
      assert.equal(consoleError.mock.callCount(), 0);
    } finally {
      consoleError.mock.restore();
    }
  });

  it('solo envía notification_url cuando hay BACKEND_PUBLIC_URL', async () => {
    const stub = createFetchStub(successResponse);

    await createPaymentPreference(
      INPUT,
      buildOptions(stub.fetchImpl, {
        backendPublicUrl: 'https://subi.ngrok-free.app/',
      }),
    );

    const body = JSON.parse(stub.calls[0].init.body);

    assert.equal(
      body.notification_url,
      'https://subi.ngrok-free.app/api/payments/webhook',
    );
  });

  it('devuelve el id y el init_point de la respuesta', async () => {
    const stub = createFetchStub(successResponse);

    const result = await createPaymentPreference(
      INPUT,
      buildOptions(stub.fetchImpl),
    );

    assert.deepEqual(result, {
      preferenceId: PREFERENCE_ID,
      paymentUrl: INIT_POINT,
    });
  });

  it('usa sandbox_init_point como respaldo si falta init_point', async () => {
    const stub = createFetchStub(() =>
      jsonResponse({
        id: PREFERENCE_ID,
        sandbox_init_point: SANDBOX_INIT_POINT,
      }),
    );

    const result = await createPaymentPreference(
      INPUT,
      buildOptions(stub.fetchImpl),
    );

    assert.equal(result.paymentUrl, SANDBOX_INIT_POINT);
  });

  it('usa el token y el frontend de env cuando no se inyectan', async () => {
    const stub = createFetchStub(successResponse);

    // setup.js define un token ficticio y vacía BACKEND_PUBLIC_URL.
    await createPaymentPreference(INPUT, { fetchImpl: stub.fetchImpl });

    const { init } = stub.calls[0];

    assert.equal(init.headers.Authorization, 'Bearer test-access-token');

    const body = JSON.parse(init.body);
    const expectedFrontendUrl = env.frontendUrl.replace(/\/+$/, '');

    assert.equal(
      body.back_urls.success,
      `${expectedFrontendUrl}/reservas/pago/exito`,
    );
    assert.equal('notification_url' in body, false);
  });

  for (const status of [400, 500]) {
    it(`lanza PaymentGatewayError ante una respuesta ${status}`, async () => {
      const stub = createFetchStub(() =>
        jsonResponse({ message: 'detalle' }, status),
      );

      await assert.rejects(
        createPaymentPreference(INPUT, buildOptions(stub.fetchImpl)),
        (error) => {
          assert.ok(error instanceof PaymentGatewayError);
          assert.equal(error.name, 'PaymentGatewayError');
          assert.equal(error.reason, 'http_error');
          assert.equal(error.httpStatus, status);
          assert.match(error.message, new RegExp(String(status)));
          assert.equal(error.message.includes('detalle'), false);
          return true;
        },
      );
    });
  }

  it('lanza PaymentGatewayError ante un error de red', async () => {
    const stub = createFetchStub(async () => {
      throw new TypeError('fetch failed');
    });

    await assert.rejects(
      createPaymentPreference(INPUT, buildOptions(stub.fetchImpl)),
      (error) => {
        assert.ok(error instanceof PaymentGatewayError);
        assert.equal(error.reason, 'network_error');
        assert.equal(error.httpStatus, null);
        return true;
      },
    );
  });

  it('lanza PaymentGatewayError cuando la llamada supera el timeout', async () => {
    const stub = createFetchStub(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener(
            'abort',
            () => reject(init.signal.reason),
            { once: true },
          );
        }),
    );

    await assert.rejects(
      createPaymentPreference(
        INPUT,
        buildOptions(stub.fetchImpl, { timeoutMs: 5 }),
      ),
      (error) => {
        assert.ok(error instanceof PaymentGatewayError);
        assert.equal(error.reason, 'timeout');
        return true;
      },
    );
  });

  it('lanza PaymentGatewayError si la respuesta no es JSON', async () => {
    const stub = createFetchStub(
      () => new Response('no es json', { status: 201 }),
    );

    await assert.rejects(
      createPaymentPreference(INPUT, buildOptions(stub.fetchImpl)),
      (error) => {
        assert.ok(error instanceof PaymentGatewayError);
        assert.equal(error.reason, 'invalid_response');
        return true;
      },
    );
  });

  it('lanza PaymentGatewayError si faltan el id o la URL', async () => {
    const incompletePayloads = [
      { init_point: INIT_POINT },
      { id: PREFERENCE_ID },
      { id: '', init_point: INIT_POINT },
      { id: PREFERENCE_ID, init_point: '' },
    ];

    for (const payload of incompletePayloads) {
      const stub = createFetchStub(() => jsonResponse(payload));

      await assert.rejects(
        createPaymentPreference(INPUT, buildOptions(stub.fetchImpl)),
        (error) => {
          assert.ok(error instanceof PaymentGatewayError);
          assert.equal(error.reason, 'invalid_response');
          return true;
        },
      );
    }
  });

  it('sin token configurado lanza PaymentGatewayError sin llamar a fetch', async () => {
    const stub = createFetchStub(successResponse);

    await assert.rejects(
      createPaymentPreference(
        INPUT,
        buildOptions(stub.fetchImpl, { accessToken: '' }),
      ),
      (error) => {
        assert.ok(error instanceof PaymentGatewayError);
        assert.equal(error.reason, 'missing_token');
        return true;
      },
    );

    assert.equal(stub.calls.length, 0);
  });

  it('rechaza un título que supera el tope', async () => {
    const stub = createFetchStub(successResponse);
    const longTitle = 'a'.repeat(MAX_ITEM_TITLE_LENGTH + 1);

    await assert.rejects(
      createPaymentPreference(
        { ...INPUT, title: longTitle },
        buildOptions(stub.fetchImpl),
      ),
      (error) => {
        assert.ok(error instanceof PaymentGatewayError);
        assert.equal(error.reason, 'invalid_title');
        return true;
      },
    );

    assert.equal(stub.calls.length, 0);
  });

  it('ni el mensaje del error ni lo logueado contienen el token', async () => {
    const stub = createFetchStub(() =>
      jsonResponse({ message: 'detalle' }, 400),
    );
    const consoleError = mock.method(console, 'error', () => {});

    try {
      await assert.rejects(
        createPaymentPreference(INPUT, buildOptions(stub.fetchImpl)),
        (error) => {
          assert.ok(error instanceof PaymentGatewayError);
          assert.equal(error.message.includes(ACCESS_TOKEN), false);
          return true;
        },
      );

      assert.ok(consoleError.mock.callCount() >= 1);

      const logged = JSON.stringify(
        consoleError.mock.calls.map((call) => call.arguments),
      );

      assert.equal(logged.includes('http_error'), true);
      assert.equal(logged.includes(ACCESS_TOKEN), false);
    } finally {
      consoleError.mock.restore();
    }
  });
});

describe('getPaymentById', () => {
  it('consulta la URL del pago con el id codificado y el encabezado de autorización', async () => {
    const paymentId = 'abc/123 456';
    const stub = createFetchStub(() => paymentResponse(paymentPayload()));

    await getPaymentById(paymentId, buildPaymentOptions(stub.fetchImpl));

    assert.equal(stub.calls.length, 1);

    const { url, init } = stub.calls[0];

    assert.equal(url, `${PAYMENTS_URL}/abc%2F123%20456`);
    assert.equal(url, `${PAYMENTS_URL}/${encodeURIComponent(paymentId)}`);
    assert.equal(init.method, 'GET');
    assert.deepEqual(Object.keys(init.headers), ['Authorization']);
    assert.equal(init.headers.Authorization, `Bearer ${ACCESS_TOKEN}`);
    assert.equal('body' in init, false);
  });

  it('devuelve solo el estado, la referencia, el monto y la moneda', async () => {
    const stub = createFetchStub(() => paymentResponse(paymentPayload()));

    const result = await getPaymentById(
      PAYMENT_ID,
      buildPaymentOptions(stub.fetchImpl),
    );

    assert.deepEqual(result, {
      status: 'approved',
      externalReference: INPUT.bookingId,
      transactionAmount: 1800.15,
      currencyId: 'ARS',
    });
  });

  const AMOUNT_CASES = [
    { name: 'número', amount: 1800.15 },
    { name: 'cadena', amount: '1800.15' },
  ];

  for (const { name, amount } of AMOUNT_CASES) {
    it(`devuelve transaction_amount tal cual cuando es ${name}`, async () => {
      const stub = createFetchStub(() =>
        paymentResponse(paymentPayload({ transaction_amount: amount })),
      );

      const result = await getPaymentById(
        PAYMENT_ID,
        buildPaymentOptions(stub.fetchImpl),
      );

      assert.equal(result.transactionAmount, amount);
      assert.equal(typeof result.transactionAmount, typeof amount);
    });
  }

  const EMPTY_REFERENCE_CASES = [
    { name: 'ausente', payload: paymentWithout('external_reference') },
    { name: 'null', payload: paymentPayload({ external_reference: null }) },
    { name: 'vacío', payload: paymentPayload({ external_reference: '' }) },
    {
      name: 'con solo espacios',
      payload: paymentPayload({ external_reference: '   ' }),
    },
  ];

  for (const { name, payload } of EMPTY_REFERENCE_CASES) {
    it(`devuelve externalReference null si external_reference está ${name}`, async () => {
      const stub = createFetchStub(() => paymentResponse(payload));

      const result = await getPaymentById(
        PAYMENT_ID,
        buildPaymentOptions(stub.fetchImpl),
      );

      assert.equal(result.externalReference, null);
    });
  }

  // La referencia ausente o vacía no es un error de la respuesta: se devuelve
  // null y el service decide. Un tipo distinto sí invalida toda la respuesta.
  const NON_STRING_REFERENCES = [123, true, {}, [], 1.5];

  for (const value of NON_STRING_REFERENCES) {
    it(`lanza invalid_response si external_reference es ${JSON.stringify(value)}`, async () => {
      const stub = createFetchStub(() =>
        paymentResponse(paymentPayload({ external_reference: value })),
      );

      await assertGatewayError(
        getPaymentById(PAYMENT_ID, buildPaymentOptions(stub.fetchImpl)),
        { reason: 'invalid_response', httpStatus: 200 },
      );
    });
  }

  const INVALID_FIELD_VALUES = [
    { name: 'ausente', value: undefined },
    { name: 'null', value: null },
    { name: 'vacío', value: '' },
    { name: 'con solo espacios', value: '   ' },
    { name: 'booleano', value: true },
    { name: 'objeto', value: {} },
  ];

  const REQUIRED_PAYMENT_FIELDS = [
    'status',
    'transaction_amount',
    'currency_id',
  ];

  for (const field of REQUIRED_PAYMENT_FIELDS) {
    for (const { name, value } of INVALID_FIELD_VALUES) {
      it(`lanza invalid_response si ${field} está ${name}`, async () => {
        const stub = createFetchStub(() =>
          paymentResponse(paymentPayload({ [field]: value })),
        );

        await assertGatewayError(
          getPaymentById(PAYMENT_ID, buildPaymentOptions(stub.fetchImpl)),
          { reason: 'invalid_response', httpStatus: 200 },
        );
      });
    }
  }

  it('lanza invalid_response si la respuesta no es JSON', async () => {
    const stub = createFetchStub(
      () => new Response('no es json', { status: 200 }),
    );

    await assertGatewayError(
      getPaymentById(PAYMENT_ID, buildPaymentOptions(stub.fetchImpl)),
      { reason: 'invalid_response', httpStatus: 200 },
    );
  });

  it('distingue un 404 con reason not_found', async () => {
    const stub = createFetchStub(() =>
      paymentResponse({ message: 'no encontrado' }, 404),
    );

    await assertGatewayError(
      getPaymentById(PAYMENT_ID, buildPaymentOptions(stub.fetchImpl)),
      { reason: 'not_found', httpStatus: 404 },
    );
  });

  for (const status of [401, 403, 429, 500]) {
    it(`lanza http_error ante una respuesta ${status}`, async () => {
      const stub = createFetchStub(() =>
        paymentResponse({ message: 'detalle' }, status),
      );

      await assertGatewayError(
        getPaymentById(PAYMENT_ID, buildPaymentOptions(stub.fetchImpl)),
        { reason: 'http_error', httpStatus: status },
      );
    });
  }

  // Con un timeout corto y un fetch que lanza al instante, el test no espera
  // los 10 segundos del valor real.
  it('lanza timeout cuando el fetch aborta por vencimiento', async () => {
    const stub = createFetchStub(async () => {
      const error = new Error('timeout');
      error.name = 'TimeoutError';
      throw error;
    });

    await assertGatewayError(
      getPaymentById(
        PAYMENT_ID,
        buildPaymentOptions(stub.fetchImpl, { timeoutMs: 5 }),
      ),
      { reason: 'timeout', httpStatus: null },
    );
  });

  it('lanza network_error ante un error de red', async () => {
    const stub = createFetchStub(async () => {
      throw new TypeError('fetch failed');
    });

    await assertGatewayError(
      getPaymentById(PAYMENT_ID, buildPaymentOptions(stub.fetchImpl)),
      { reason: 'network_error', httpStatus: null },
    );
  });

  it('sin token configurado lanza missing_token sin llamar a fetch', async () => {
    const stub = createFetchStub(() => paymentResponse(paymentPayload()));

    await assertGatewayError(
      getPaymentById(
        PAYMENT_ID,
        buildPaymentOptions(stub.fetchImpl, { accessToken: '' }),
      ),
      { reason: 'missing_token' },
    );

    assert.equal(stub.calls.length, 0);
  });

  it('ni el mensaje del error ni lo logueado contienen el token ni el id del pago', async () => {
    const paymentId = '998877665544';
    const stub = createFetchStub(() =>
      paymentResponse({ message: 'detalle' }, 400),
    );
    const consoleError = mock.method(console, 'error', () => {});

    try {
      await assert.rejects(
        getPaymentById(paymentId, buildPaymentOptions(stub.fetchImpl)),
        (error) => {
          assert.ok(error instanceof PaymentGatewayError);
          assert.equal(error.message.includes(ACCESS_TOKEN), false);
          assert.equal(error.message.includes(paymentId), false);
          return true;
        },
      );

      assert.ok(consoleError.mock.callCount() >= 1);

      const logged = JSON.stringify(
        consoleError.mock.calls.map((call) => call.arguments),
      );

      assert.equal(logged.includes('http_error'), true);
      assert.equal(logged.includes(ACCESS_TOKEN), false);
      assert.equal(logged.includes(paymentId), false);
    } finally {
      consoleError.mock.restore();
    }
  });
});

