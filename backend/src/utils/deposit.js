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

// Total en pesos = precio * asientos. La seña en centavos es total * 15.
export function calculateDepositCents(pricePerSeat, seatsReserved) {
  const price = parsePositiveInteger(pricePerSeat, 'El precio por asiento');
  const seats = parsePositiveInteger(seatsReserved, 'La cantidad de asientos');

  return price * seats * DEPOSIT_PERCENTAGE;
}

export function calculateDepositAmount(pricePerSeat, seatsReserved) {
  const depositCents = calculateDepositCents(pricePerSeat, seatsReserved);
  const pesos = Math.trunc(depositCents / CENTS_PER_PESO);
  const cents = depositCents % CENTS_PER_PESO;

  return `${pesos}.${String(cents).padStart(2, '0')}`;
}
