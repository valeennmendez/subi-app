import { Router } from 'express';
import { getMyBooking } from '../controllers/booking.controller.js';
import {
  createTrip,
  getTrip,
  listMyTrips,
  searchTrips,
} from '../controllers/trip.controller.js';
import { optionalAuth, requireAuth } from '../middlewares/auth.middleware.js';
import { validate, validateQuery } from '../middlewares/validate.middleware.js';
import {
  createTripSchema,
  searchTripsQuerySchema,
} from '../validators/trip.validator.js';

export const tripsRouter = Router();

// /mine se declara antes que cualquier /:id futuro (Fase 4): Express resuelve
// en orden y "mine" nunca debe interpretarse como un id.
tripsRouter.get('/mine', requireAuth, listMyTrips);

tripsRouter.get(
  '/',
  optionalAuth,
  validateQuery(searchTripsQuerySchema),
  searchTrips,
);

// La reserva propia en un viaje es un subrecurso del viaje: vive acá y delega
// en el controller de reservas. Tiene dos segmentos, así que no puede chocar
// con /mine ni con /:id; igual se declara antes de /:id, la más general.
tripsRouter.get('/:id/my-booking', requireAuth, getMyBooking);

tripsRouter.get('/:id', optionalAuth, getTrip);

tripsRouter.post('/', requireAuth, validate(createTripSchema), createTrip);
