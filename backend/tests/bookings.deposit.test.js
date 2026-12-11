import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  calculateDepositAmount,
  calculateDepositCents,
  calculateTotalAmount,
} from '../src/utils/deposit.js';

describe('cálculo de la seña', () => {
  it('calcula los centavos con enteros', () => {
    assert.equal(calculateDepositCents(1500, 2), 45000);
    assert.equal(calculateDepositCents(12001, 1), 180015);
  });

  it('acepta el precio como string de NUMERIC(10,2)', () => {
    assert.equal(calculateDepositCents('1500.00', 2), 45000);
    assert.equal(calculateDepositCents('12001.00', 1), 180015);
  });

  it('devuelve el monto en pesos con dos decimales', () => {
    assert.equal(calculateDepositAmount(1500, 2), '450.00');
    assert.equal(calculateDepositAmount(12001, 1), '1800.15');
    assert.equal(calculateDepositAmount(7, 1), '1.05');
    assert.equal(calculateDepositAmount(1, 1), '0.15');
  });

  it('formatea el monto a partir del string de NUMERIC(10,2)', () => {
    assert.equal(calculateDepositAmount('1500.00', 2), '450.00');
  });

  it('lanza un error si el precio tiene decimales', () => {
    assert.throws(
      () => calculateDepositCents('1500.50', 1),
      /El precio por asiento debe ser un entero positivo/,
    );
    assert.throws(
      () => calculateDepositAmount(1500.5, 1),
      /El precio por asiento debe ser un entero positivo/,
    );
  });

  it('lanza un error si el precio no es un entero positivo', () => {
    for (const invalidPrice of [0, -1, 'abc', null, undefined, '1e3']) {
      assert.throws(
        () => calculateDepositCents(invalidPrice, 1),
        /El precio por asiento debe ser un entero positivo/,
      );
    }
  });

  it('lanza un error si los asientos no son un entero positivo', () => {
    for (const invalidSeats of [0, -1, 1.5, null, undefined]) {
      assert.throws(
        () => calculateDepositCents(1500, invalidSeats),
        /La cantidad de asientos debe ser un entero positivo/,
      );
    }
  });

  it('calculateDepositAmount también valida las entradas', () => {
    assert.throws(
      () => calculateDepositAmount(1500, 1.5),
      /La cantidad de asientos debe ser un entero positivo/,
    );
  });
});

describe('cálculo del total de la reserva', () => {
  // Convierte "149.85" a 14985 para comparar montos sin flotantes.
  function amountToCents(amount) {
    assert.match(amount, /^\d+\.\d{2}$/);
    const [pesos, cents] = amount.split('.');

    return Number(pesos) * 100 + Number(cents);
  }

  it('calcula el total en pesos con dos decimales', () => {
    assert.equal(calculateTotalAmount(1500, 2), '3000.00');
    assert.equal(calculateTotalAmount(1, 1), '1.00');
    assert.equal(calculateTotalAmount(5000000, 8), '40000000.00');
  });

  it('acepta el precio como string de NUMERIC(10,2)', () => {
    assert.equal(calculateTotalAmount('1500.00', 2), '3000.00');
    assert.equal(calculateTotalAmount('1.00', 1), '1.00');
  });

  it('lanza un error si el precio no es un entero positivo', () => {
    for (const invalidPrice of [
      1500.5,
      '1500.50',
      0,
      -1,
      'abc',
      null,
      undefined,
    ]) {
      assert.throws(
        () => calculateTotalAmount(invalidPrice, 1),
        /El precio por asiento debe ser un entero positivo/,
      );
    }
  });

  it('lanza un error si los asientos no son un entero positivo', () => {
    for (const invalidSeats of [1.5, 0, -1, 'abc', null, undefined]) {
      assert.throws(
        () => calculateTotalAmount(1500, invalidSeats),
        /La cantidad de asientos debe ser un entero positivo/,
      );
    }
  });

  it('es síncrona y devuelve un string', () => {
    const total = calculateTotalAmount(1500, 2);

    assert.equal(typeof total, 'string');
    assert.equal(total instanceof Promise, false);
  });

  it('es coherente con la seña, comparado en centavos enteros', () => {
    const pairs = [
      [1500, 2],
      [12001, 1],
      [7, 1],
      [1, 1],
      [5000000, 8],
      [333, 3],
    ];

    for (const [price, seats] of pairs) {
      const totalCents = amountToCents(
        calculateTotalAmount(price, seats),
      );
      const depositCents = amountToCents(
        calculateDepositAmount(price, seats),
      );

      assert.equal(calculateDepositCents(price, seats), price * seats * 15);
      assert.equal(depositCents, (totalCents * 15) / 100);
      assert.ok(Number.isInteger(depositCents));
    }
  });
});
