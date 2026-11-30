import { describe, expect, it } from 'vitest';
import { HOLD_TTL_MS } from '../../src/domain/rules/payment-hold';

describe('HOLD_TTL_MS', () => {
  it('mantiene el horario apartado exactamente 10 minutos', () => {
    expect(HOLD_TTL_MS).toBe(10 * 60_000);
  });
});
