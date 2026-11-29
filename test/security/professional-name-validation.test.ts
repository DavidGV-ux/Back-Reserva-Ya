import { describe, expect, it } from 'vitest';
import { ownerSettingsSchema, professionalName } from '../../src/entrypoints/http/routes/roles.routes';

describe('validación de nombres de profesionales', () => {
  it('rechaza dígitos en alta, invitación y edición', () => {
    expect(professionalName.safeParse('Ana 2').success).toBe(false);
    expect(professionalName.safeParse('Ana María').success).toBe(true);
  });
});

describe('configuración bancaria', () => {
  it('rechaza operadores NoSQL y exige nombre del banco', () => {
    expect(ownerSettingsSchema.safeParse({ bankAccount: { $ne: null }, bankName: 'Banco' }).success).toBe(false);
    expect(ownerSettingsSchema.safeParse({ bankAccount: '123456', bankName: 'Banco' }).success).toBe(true);
    expect(ownerSettingsSchema.safeParse({ bankAccount: '123456' }).success).toBe(false);
  });
});
