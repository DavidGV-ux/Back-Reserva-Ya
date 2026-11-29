import { afterEach, describe, expect, it } from 'vitest';
import { decryptBankAccount, encryptBankAccount } from '../../src/shared/crypto';

describe('bank account encryption', () => {
  afterEach(() => {
    delete process.env.BANK_ENCRYPTION_KEY;
  });

  it('cifra el número completo y solo lo devuelve al descifrar', () => {
    process.env.BANK_ENCRYPTION_KEY = 'test-bank-key';
    const encrypted = encryptBankAccount('123 456 789');
    expect(encrypted).not.toContain('456');
    expect(encrypted.split(':')).toHaveLength(3);
    expect(decryptBankAccount(encrypted)).toBe('123 456 789');
  });
});
