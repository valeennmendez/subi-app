import { Router } from 'express';
import {
  createBooking,
  getBooking,
} from '../controllers/booking.controller.js';
import { requireAuth } from '../middlewares/auth.middleware.js';
import { validate } from '../middlewares/validate.middleware.js';
import { createBookingSchema } from '../validators/booking.validator.js';

export const bookingsRouter = Router();

// requireAuth va antes de validate para que un body inválido sin sesión
// responda 401 y no 400, igual que en POST /api/trips.
bookingsRouter.post(
  '/',
  requireAuth,
  validate(createBookingSchema),
  createBooking,
);

// requireAuth va primero: sin sesión la respuesta es 401 aunque el id sea
// inválido. El :id se valida en el service con isUuid, igual que en viajes.
bookingsRouter.get('/:id', requireAuth, getBooking);
