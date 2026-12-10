import { processPaymentWebhook } from '../services/payment-webhook.service.js';

// El cuerpo del aviso no se usa: el estado real se consulta a MercadoPago.
export async function receivePaymentWebhook(req, res) {
  await processPaymentWebhook(req.webhook);

  return res.status(200).json({ received: true });
}
