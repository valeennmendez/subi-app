import Joi from 'joi';
import { isUuid } from '../utils/uuid.js';

const MIN_SEATS = 1;
const MAX_SEATS = 8;

function validateUuid(value, helpers) {
  if (!isUuid(value)) {
    return helpers.error('uuid.invalid');
  }

  return value;
}

const tripIdSchema = Joi.string()
  .strict()
  .custom(validateUuid)
  .required()
  .messages({
    'any.required': 'El viaje es obligatorio',
    'string.base': 'El id del viaje no es válido',
    'string.empty': 'El viaje es obligatorio',
    'uuid.invalid': 'El id del viaje no es válido',
  });

// .strict() desactiva la conversión: un string numérico ("2") se rechaza
// aunque validate() use convert: true para el resto del body.
const seatsReservedSchema = Joi.number()
  .strict()
  .integer()
  .min(MIN_SEATS)
  .max(MAX_SEATS)
  .required()
  .messages({
    'any.required': 'La cantidad de asientos es obligatoria',
    'number.base': 'La cantidad de asientos debe ser un número entero',
    'number.integer': 'La cantidad de asientos debe ser un número entero',
    'number.min': `Debe reservarse al menos ${MIN_SEATS} asiento`,
    'number.max': `No se pueden reservar más de ${MAX_SEATS} asientos`,
  });

export const createBookingSchema = Joi.object({
  trip_id: tripIdSchema,
  seats_reserved: seatsReservedSchema,
})
  .unknown(false)
  .messages({
    'object.base': 'El cuerpo de la solicitud debe ser un objeto JSON',
    'object.unknown': 'El campo {{#label}} no está permitido',
  });
