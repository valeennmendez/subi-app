// La seña es el 15% del total, calculada solo en el backend y con enteros:
// nunca se acepta un monto enviado por el cliente y nunca se redondea.
const DEPOSIT_PERCENTAGE = 15;
const CENTS_PER_PESO = 100;

// NUMERIC(10,2) llega desde pg como string ("1500.00"), por eso se acepta un
// string numérico solo si no tiene parte decimal distinta de cero.
const INTEGER_STRING_PATTERN = /^\d+(?:\.0+)?$/;

function parsePositiveInteger(value, label) {
  if (typeof value === 'number') {
    if (Number.isInteger(value) && value > 0) {
      return value;
    }
  } else if (typeof value === 'string' && INTEGER_STRING_PATTERN.test(value)) {
    const parsed = Number(value);

    if (Number.isSafeInteger(parsed) && parsed > 0) {
      return parsed;
    }
  }

  // Condición imposible desde la API (el validador exige enteros): el detalle
  // queda en el log del 500 y el cliente recibe el mensaje genérico.
  throw new Error(`${label} debe ser un entero positivo para calcular la seña`);
}

// Los centavos se pasan a pesos con dos decimales sin usar flotantes.
function formatAmountFromCents(cents) {
  const pesos = Math.trunc(cents / CENTS_PER_PESO);
  const remainder = cents % CENTS_PER_PESO;

  return `${pesos}.${String(remainder).padStart(2, '0')}`;
}

// Total en pesos = precio * asientos. La seña en centavos es total * 15.
export function calculateDepositCents(pricePerSeat, seatsReserved) {
  const price = parsePositiveInteger(pricePerSeat, 'El precio por asiento');
  const seats = parsePositiveInteger(seatsReserved, 'La cantidad de asientos');

  return price * seats * DEPOSIT_PERCENTAGE;
}

export function calculateDepositAmount(pricePerSeat, seatsReserved) {
  const depositCents = calculateDepositCents(pricePerSeat, seatsReserved);

  return formatAmountFromCents(depositCents);
}

// Total informativo de la reserva (sin la seña), con el mismo formato que
// deposit_amount. Reutiliza la validación de enteros de la seña.
export function calculateTotalAmount(pricePerSeat, seatsReserved) {
  const price = parsePositiveInteger(pricePerSeat, 'El precio por asiento');
  const seats = parsePositiveInteger(seatsReserved, 'La cantidad de asientos');

  return formatAmountFromCents(price * seats * CENTS_PER_PESO);
}
