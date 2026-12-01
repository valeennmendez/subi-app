import { Router } from 'express';
import { createBooking } from '../controllers/booking.controller.js';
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
