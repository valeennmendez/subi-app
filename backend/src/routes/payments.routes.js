import { Router } from 'express';
import { receivePaymentWebhook } from '../controllers/payment.controller.js';
import { verifyMercadoPagoSignature } from '../middlewares/mercadopago-signature.middleware.js';

export const paymentsRouter = Router();

// La firma se valida antes de tocar la base. MercadoPago siempre avisa por
// POST y el cuerpo no se usa.
paymentsRouter.post(
  '/webhook',
  verifyMercadoPagoSignature,
  receivePaymentWebhook,
);
