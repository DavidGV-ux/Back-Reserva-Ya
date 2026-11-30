import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';

const { sendCode } = vi.hoisted(() => ({ sendCode: vi.fn(async () => true) }));
vi.mock('../../src/entrypoints/http/whatsapp-events', () => ({
  publishPhoneVerificationCode: sendCode,
  publishUserInvite: vi.fn(async () => false),
}));

import { ProfileUseCases } from '../../src/application/usecases/profile/profile.usecases';
import { UserProfile } from '../../src/domain/entities';

class ProfilesInMemory {
  rows = new Map<string, UserProfile>();
  async findByKeycloakUserId(id: string) {
    return this.rows.get(id) ?? null;
  }
  async findByPhone(digits: string) {
    for (const p of this.rows.values()) if (p.phoneDigits === digits) return p;
    return null;
  }
  async findByVerificationToken(token: string) {
    for (const p of this.rows.values()) if (p.verificationToken === token) return p;
    return null;
  }
  async upsert(p: UserProfile) {
    this.rows.set(p.keycloakUserId, { ...p });
    return p;
  }
  async deleteByKeycloakUserId(id: string) {
    return this.rows.delete(id);
  }
}

const profile = (overrides: Partial<UserProfile> = {}): UserProfile => ({
  keycloakUserId: 'kc-1',
  phone: '+573001112233',
  phoneDigits: '573001112233',
  name: 'Ana',
  phoneVerified: true,
  updatedAt: '2026-11-29T00:00:00.000Z',
  createdAt: '2026-11-29T00:00:00.000Z',
  ...overrides,
});

describe('ProfileUseCases — recuperación de contraseña por WhatsApp', () => {
  let profiles: ProfilesInMemory;
  let resetPassword: ReturnType<typeof vi.fn>;
  let usecases: ProfileUseCases;

  beforeEach(() => {
    sendCode.mockClear();
    profiles = new ProfilesInMemory();
    profiles.rows.set('kc-1', profile());
    resetPassword = vi.fn(async () => undefined);
    usecases = new ProfileUseCases({
      userProfiles: profiles,
      pendingRegistrations: {} as never,
    });
  });

  it('envía el código al WhatsApp y persiste solo su hash', async () => {
    await usecases.requestPasswordReset('+573001112233');

    expect(sendCode).toHaveBeenCalledWith(
      expect.objectContaining({ phone: '+573001112233', name: 'Ana' }),
    );
    const code = String(sendCode.mock.calls[0][0].code);
    expect(code).toMatch(/^\d{6}$/);
    const saved = profiles.rows.get('kc-1')!;
    expect(saved.verificationCodeHash).toBe(createHash('sha256').update(code).digest('hex'));
    expect(saved.verificationCodeHash).not.toBe(code);
    expect(saved.codeExpiresAt).toBeTruthy();
  });

  it('compara el código, guarda la clave nueva y deja el código sin uso', async () => {
    await usecases.requestPasswordReset('+573001112233');
    const code = String(sendCode.mock.calls[0][0].code);

    await expect(
      usecases.verifyPasswordResetCode({ phone: '+573001112233', code: '000000' === code ? '111111' : '000000' }),
    ).rejects.toThrowError(/invalid code/i);

    await expect(
      usecases.verifyPasswordResetCode({ phone: '+573001112233', code }),
    ).resolves.toEqual({ ok: true });

    await usecases.confirmPasswordReset({
      phone: '+573001112233',
      code,
      password: 'NuevaClave123!',
      identity: { resetPassword },
    });

    expect(resetPassword).toHaveBeenCalledWith('kc-1', 'NuevaClave123!');
    const saved = profiles.rows.get('kc-1')!;
    expect(saved.verificationCodeHash).toBeUndefined();
    expect(saved.codeExpiresAt).toBeUndefined();
    await expect(
      usecases.verifyPasswordResetCode({ phone: '+573001112233', code }),
    ).rejects.toThrow();
  });

  it('no revela si el teléfono está registrado', async () => {
    profiles.rows.clear();
    await expect(usecases.requestPasswordReset('+573009999999')).resolves.toEqual({
      retryAfterSeconds: 0,
    });
    expect(sendCode).not.toHaveBeenCalled();
  });
});
