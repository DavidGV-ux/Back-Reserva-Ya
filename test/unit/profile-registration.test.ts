import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ProfileUseCases } from '../../src/application/usecases/profile/profile.usecases';
import { PendingRegistration, UserProfile } from '../../src/domain/entities';
import { ValidationError, ConflictError } from '../../src/shared/errors';

/** Repositorio en memoria para pending_registrations. */
class PendingInMemory {
  rows = new Map<string, PendingRegistration>();

  async create(r: PendingRegistration): Promise<void> {
    this.rows.set(r.id, { ...r });
  }
  async findById(id: string): Promise<PendingRegistration | null> {
    return this.rows.get(id) ?? null;
  }
  async findByPhone(phoneDigits: string): Promise<PendingRegistration | null> {
    for (const r of this.rows.values()) if (r.phoneDigits === phoneDigits) return r;
    return null;
  }
  async findByEmail(email: string): Promise<PendingRegistration | null> {
    for (const r of this.rows.values()) if (r.email === email) return r;
    return null;
  }
  async deleteById(id: string): Promise<boolean> {
    return this.rows.delete(id);
  }
  async deleteByPhone(phoneDigits: string): Promise<boolean> {
    let deleted = false;
    for (const [id, r] of this.rows) {
      if (r.phoneDigits === phoneDigits) {
        this.rows.delete(id);
        deleted = true;
      }
    }
    return deleted;
  }
  async markAsVerified(id: string): Promise<void> {
    const r = this.rows.get(id);
    if (r) Object.assign(r, { phoneVerified: true, codeHash: '', verificationAttempts: 0 });
  }
  async markCompleted(id: string, data: { keycloakUserId: string; completedAt: string }): Promise<void> {
    const r = this.rows.get(id);
    if (r) Object.assign(r, { keycloakUserId: data.keycloakUserId, completedAt: data.completedAt });
  }
  async incrementAttempts(id: string, attempts: number): Promise<void> {
    const r = this.rows.get(id);
    if (r) (r as any).verificationAttempts = attempts;
  }
}

class ProfilesInMemory {
  rows = new Map<string, UserProfile>();
  async findByKeycloakUserId(id: string): Promise<UserProfile | null> {
    return this.rows.get(id) ?? null;
  }
  async findByPhone(digits: string): Promise<UserProfile | null> {
    for (const p of this.rows.values()) if (p.phoneDigits === digits) return p;
    return null;
  }
  async findByVerificationToken(token: string): Promise<UserProfile | null> {
    for (const p of this.rows.values()) if (p.verificationToken === token) return p;
    return null;
  }
  async upsert(p: UserProfile): Promise<UserProfile> {
    this.rows.set(p.keycloakUserId, { ...p });
    return p;
  }
  async deleteByKeycloakUserId(id: string): Promise<boolean> {
    return this.rows.delete(id);
  }
}

const baseInput = {
  email: 'loop@test.com',
  phone: '+573001112233',
  city: 'Tunja',
  firstName: 'Ana',
  lastName: 'Perez',
  password: 'secreta123',
};

describe('ProfileUseCases — reintento de registro (bucle de verificación)', () => {
  let pendings: PendingInMemory;
  let profiles: ProfilesInMemory;
  let usecases: ProfileUseCases;

  beforeEach(() => {
    pendings = new PendingInMemory();
    profiles = new ProfilesInMemory();
    usecases = new ProfileUseCases({ userProfiles: profiles, pendingRegistrations: pendings as any });
  });

  it('guarda un teléfono nuevo como pendiente de verificación', async () => {
    const saved = await usecases.save({
      keycloakUserId: 'kc-nuevo',
      phone: '+57 300 111 2233',
      city: 'Tunja',
    });

    expect(saved.phoneVerified).toBe(false);
    expect((await usecases.get('kc-nuevo'))?.phoneVerified).toBe(false);
  });

  it('permite reintentar el registro con los mismos datos sin cooldown y conserva el id', async () => {
    const first = await usecases.requestCode(baseInput);
    // Sin esperar cooldown: segundo intento inmediato.
    const second = await usecases.requestCode(baseInput);
    expect(second.id).toBe(first.id);
    expect(second.alreadyVerified).toBeFalsy();
    expect(second.verificationToken).not.toBe(first.verificationToken);
    // Solo existe un pending para el teléfono.
    const rows = [...pendings.rows.values()].filter((r) => r.phoneDigits === '573001112233');
    expect(rows).toHaveLength(1);
  });

  it('el registro responde sin esperar al aviso de WhatsApp', async () => {
    const originalEndpoint = process.env.WHATSAPP_EVENTS_ENDPOINT;
    process.env.WHATSAPP_EVENTS_ENDPOINT = 'http://bot.local/events';
    // fetch nunca responde: si el registro lo esperara, esta prueba colgaría.
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
    try {
      const result = await Promise.race([
        usecases.requestCode(baseInput),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('registro bloqueado por WhatsApp')), 500),
        ),
      ]);
      expect(result.id).toBeTruthy();
      expect(result.verificationToken).toMatch(/^RY-[0-9a-f]{12}$/);
    } finally {
      vi.unstubAllGlobals();
      if (originalEndpoint === undefined) delete process.env.WHATSAPP_EVENTS_ENDPOINT;
      else process.env.WHATSAPP_EVENTS_ENDPOINT = originalEndpoint;
    }
  });

  it('el token del deep link verifica solo desde el teléfono del pending y se regenera al reintentar', async () => {
    const first = await usecases.requestCode(baseInput);
    const second = await usecases.requestCode(baseInput);

    expect(second.verificationToken).toMatch(/^RY-[0-9a-f]{12}$/);
    expect(second.verificationToken).not.toBe(first.verificationToken);
    await expect(
      usecases.verifyVerificationTokenByPhone({
        phone: baseInput.phone,
        token: first.verificationToken,
      }),
    ).rejects.toThrowError(/invalid code/i);

    const verified = await usecases.verifyVerificationTokenByPhone({
      phone: baseInput.phone,
      token: second.verificationToken,
    });
    expect(verified).toEqual({ id: first.id, verified: true });

    await expect(
      usecases.verifyVerificationTokenByPhone({
        phone: '+573009999999',
        token: second.verificationToken,
      }),
    ).rejects.toThrowError(/no pending registration/i);
  });

  it('regenera el código si el reintento llega con el código ya expirado', async () => {
    const first = await usecases.requestCode(baseInput);
    // Simular expiración del código.
    const row = pendings.rows.get(first.id)!;
    row.codeExpiresAt = new Date(Date.now() - 1000).toISOString();
    const second = await usecases.requestCode(baseInput);
    expect(second.id).toBe(first.id);
    expect(second.code).not.toBe(first.code);
    const updated = pendings.rows.get(first.id)!;
    expect(new Date(updated.codeExpiresAt).getTime()).toBeGreaterThan(Date.now());
    // El código nuevo verifica correctamente.
    const res = await usecases.verifyCodeById({ id: first.id, code: second.code });
    expect(res.verified).toBe(true);
  });

  it('resetea los intentos fallidos al reanudar el registro', async () => {
    const first = await usecases.requestCode(baseInput);
    // 5 intentos fallidos del código por WhatsApp.
    for (let i = 0; i < 5; i++) {
      await expect(
        usecases.verifyCodeById({ id: first.id, code: '000000' === first.code ? '111111' : '000000' }),
      ).rejects.toThrowError(ValidationError);
    }
    await expect(
      usecases.verifyCodeById({ id: first.id, code: '000000' === first.code ? '111111' : '000000' }),
    ).rejects.toThrowError(/too many attempts/i);
    // Re-registro con los mismos datos: reanuda y limpia los intentos.
    const resumed = await usecases.requestCode(baseInput);
    expect(resumed.id).toBe(first.id);
    const row = pendings.rows.get(first.id)!;
    expect((row as any).verificationAttempts ?? 0).toBeLessThan(5);
    // Y el código correcto ahora verifica.
    const ok = await usecases.verifyCodeById({ id: first.id, code: row.code });
    expect(ok.verified).toBe(true);
  });

  it('rechaza con cooldown solo si cambian los datos (mismo teléfono)', async () => {
    await usecases.requestCode(baseInput);
    await expect(
      usecases.requestCode({ ...baseInput, email: 'otro@test.com' }),
    ).rejects.toThrowError(ConflictError);
  });

  it('permite cambiar el número en el formulario: teléfono nuevo crea registro nuevo sin cooldown', async () => {
    await usecases.requestCode(baseInput);
    const changed = await usecases.requestCode({ ...baseInput, phone: '+573004445566' });
    expect(changed.id).not.toBe('');
    expect(changed.alreadyVerified).toBeFalsy();
    const old = await pendings.findByPhone('573001112233');
    const neu = await pendings.findByPhone('573004445566');
    expect(old).toBeTruthy();
    expect(neu).toBeTruthy();
  });

  it('resend-code funciona sin enviar teléfono (usa el del pending) tras el cooldown', async () => {
    const first = await usecases.requestCode(baseInput);
    // Dentro del cooldown aún: rechaza.
    await expect(usecases.resendCode({ id: first.id, phone: '' })).rejects.toThrowError(ConflictError);
    // Simular que pasó el cooldown.
    const row = pendings.rows.get(first.id)!;
    row.createdAt = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    const resent = await usecases.resendCode({ id: first.id, phone: '' });
    expect(resent.id).toBe(first.id);
    expect(resent.code).not.toBe(first.code);
  });

  it('resend-code permite corregir el número de inmediato (sin cooldown) y resetea intentos', async () => {
    const first = await usecases.requestCode(baseInput);
    // Quemar intentos.
    for (let i = 0; i < 5; i++) {
      await expect(
        usecases.verifyCodeById({ id: first.id, code: first.code === '000000' ? '111111' : '000000' }),
      ).rejects.toThrowError(ValidationError);
    }
    const changed = await usecases.resendCode({ id: first.id, phone: '+573007778899' });
    expect(changed.id).toBe(first.id);
    const row = pendings.rows.get(first.id)!;
    expect(row.phoneDigits).toBe('573007778899');
    expect((row as any).verificationAttempts ?? 0).toBeLessThan(5);
  });

  it('resend-code no permite cambiar a un teléfono ya verificado por otra cuenta', async () => {
    await profiles.upsert({
      keycloakUserId: 'otro',
      phone: '+573007778899',
      phoneDigits: '573007778899',
      name: 'Otro',
      phoneVerified: true,
      updatedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
    });
    const first = await usecases.requestCode(baseInput);

    await expect(
      usecases.resendCode({ id: first.id, phone: '+573007778899' }),
    ).rejects.toMatchObject({ code: 'PHONE_TAKEN' });
    expect(await pendings.findByPhone('573001112233')).toBeTruthy();
  });

  it('un pending ya verificado acepta reenviar el código por WhatsApp y completa sin error de código', async () => {
    const first = await usecases.requestCode(baseInput);
    await usecases.verifyCodeById({ id: first.id, code: first.code });
    // El bot reenvía el mismo código (usuario volvió a escanear el QR):
    // no debe fallar por INVALID_CODE, debe permitir completar.
    const res = await usecases.verifyCodeById({ id: first.id, code: first.code });
    expect(res.verified).toBe(true);
    const { keycloakUserId } = await usecases.completeRegistration({
      id: first.id,
      identity: {
        createUser: async () => ({ sub: 'kc-123' }),
      },
    });
    expect(keycloakUserId).toBe('kc-123');
  });

  it('completeRegistration ya no falla por CODE_EXPIRED cuando la verificación fue exitosa', async () => {
    const first = await usecases.requestCode(baseInput);
    await usecases.verifyCodeById({ id: first.id, code: first.code });
    // El código expira justo después de verificar (creación de Keycloak falló y se reintenta tarde).
    const row = pendings.rows.get(first.id)!;
    row.codeExpiresAt = new Date(Date.now() - 1000).toISOString();
    const { keycloakUserId } = await usecases.completeRegistration({
      id: first.id,
      identity: { createUser: async () => ({ sub: 'kc-456' }) },
    });
    expect(keycloakUserId).toBe('kc-456');
  });

  it('requestCode marca alreadyVerified cuando el pending está verificado pero no completado', async () => {
    const first = await usecases.requestCode(baseInput);
    await usecases.verifyCodeById({ id: first.id, code: first.code });
    // El usuario vuelve a enviarse el formulario (página atascada).
    const second = await usecases.requestCode(baseInput);
    expect(second.alreadyVerified).toBe(true);
    expect(second.id).toBe(first.id);
  });

  it('marca completado antes de esperar a la invitación de WhatsApp', async () => {
    const first = await usecases.requestCode(baseInput);
    await usecases.verifyCodeById({ id: first.id, code: first.code });

    const originalEndpoint = process.env.WHATSAPP_EVENTS_ENDPOINT;
    const originalFetch = globalThis.fetch;
    const originalMarkCompleted = pendings.markCompleted.bind(pendings);
    const order: string[] = [];
    let finishInvite: (value: unknown) => void = () => {};

    process.env.WHATSAPP_EVENTS_ENDPOINT = 'http://localhost/internal/events';
    globalThis.fetch = (async () => {
      order.push('invite-start');
      return new Promise((resolve) => {
        finishInvite = resolve;
      });
    }) as typeof fetch;
    pendings.markCompleted = async (id, data) => {
      order.push('completed');
      return originalMarkCompleted(id, data);
    };

    try {
      const completion = usecases.completeRegistration({
        id: first.id,
        identity: { createUser: async () => ({ sub: 'kc-fast' }) },
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(order).toEqual(['completed', 'invite-start']);

      finishInvite({ ok: true });
      await completion;
    } finally {
      process.env.WHATSAPP_EVENTS_ENDPOINT = originalEndpoint;
      globalThis.fetch = originalFetch;
      pendings.markCompleted = originalMarkCompleted;
    }
  });

  it('reenviar el mensaje tras completar el registro sigue devolviendo éxito idempotente', async () => {
    const first = await usecases.requestCode(baseInput);
    await usecases.verifyVerificationTokenByPhone({
      phone: baseInput.phone,
      token: first.verificationToken,
    });
    await usecases.completeRegistration({
      id: first.id,
      identity: { createUser: async () => ({ sub: 'kc-123' }) },
    });

    const retry = await usecases.verifyVerificationTokenByPhone({
      phone: baseInput.phone,
      token: first.verificationToken,
    });

    expect(retry).toEqual({ id: first.id, verified: true });
    await expect(
      usecases.completeRegistration({
        id: first.id,
        identity: { createUser: async () => ({ sub: 'kc-otro' }) },
      }),
    ).resolves.toEqual({ keycloakUserId: 'kc-123' });
  });
});

describe('ProfileUseCases — cambio de teléfono autenticado', () => {
  const sub = 'kc-user-1';
  let pendings: PendingInMemory;
  let profiles: ProfilesInMemory;
  let usecases: ProfileUseCases;

  beforeEach(async () => {
    pendings = new PendingInMemory();
    profiles = new ProfilesInMemory();
    usecases = new ProfileUseCases({ userProfiles: profiles, pendingRegistrations: pendings as any });
    await profiles.upsert({
      keycloakUserId: sub,
      phone: '+573001112233',
      phoneDigits: '573001112233',
      name: 'Ana',
      email: 'ana@test.com',
      phoneVerified: true,
      inviteSentAt: '2026-01-01T00:00:00.000Z',
      updatedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
    });
  });

  it('changePhone devuelve token sin código y guarda el dueño en el pending', async () => {
    const result = await usecases.changePhone({ keycloakUserId: sub, phone: '+573004445566' });

    expect(result).not.toHaveProperty('code');
    expect(result.id).toBeTruthy();
    expect(result.verificationToken).toMatch(/^RY-[0-9a-f]{12}$/);
    const pending = pendings.rows.get(result.id)!;
    expect(pending.keycloakUserId).toBe(sub);
    expect(pending.phoneDigits).toBe('573004445566');
    expect(pending.firstName).toBe('Ana');
    expect(pending.passwordEncrypted).toBe('');
    expect(pending.codeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(pending.code).toBeUndefined();
    expect(new Date(pending.codeExpiresAt).getTime()).toBeGreaterThan(Date.now());
  });

  it('changePhone rechaza un teléfono usado por otra persona', async () => {
    await profiles.upsert({
      keycloakUserId: 'otro',
      phone: '+573004445566',
      phoneDigits: '573004445566',
      name: 'Otro',
      phoneVerified: true,
      updatedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
    });
    await expect(
      usecases.changePhone({ keycloakUserId: sub, phone: '+573004445566' }),
    ).rejects.toMatchObject({ code: 'PHONE_TAKEN' });

    profiles.rows.delete('otro');
    const pending: PendingRegistration = {
      id: 'p-otro',
      email: 'otro@test.com',
      phone: '+573004445566',
      phoneDigits: '573004445566',
      firstName: 'Otro',
      lastName: '',
      city: '',
      passwordEncrypted: '',
      codeHash: 'otro-hash',
      codeExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      createdAt: new Date().toISOString(),
      keycloakUserId: 'otro',
    };
    await pendings.create(pending);
    await expect(
      usecases.changePhone({ keycloakUserId: sub, phone: '+573004445566' }),
    ).rejects.toMatchObject({ code: 'PHONE_TAKEN' });
  });

  it('completePhoneChange aplica el teléfono verificado y marca el pending completado', async () => {
    const originalEndpoint = process.env.WHATSAPP_EVENTS_ENDPOINT;
    process.env.WHATSAPP_EVENTS_ENDPOINT = 'http://bot.local/events';
    let publishedCode = '';
    const fetchSpy = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      if (body.type === 'user.verify-code') publishedCode = body.user.code;
      return { ok: true } as Response;
    });
    vi.stubGlobal('fetch', fetchSpy);

    try {
      const { id } = await usecases.changePhone({ keycloakUserId: sub, phone: '+573004445566' });
      expect(publishedCode).toMatch(/^\d{6}$/);
      await usecases.verifyCodeById({ id, code: publishedCode });
      expect(await usecases.getPhoneChangeStatus(id, sub)).toEqual({
        verified: true,
        completed: false,
        expired: false,
        codeExpired: false,
      });

      await expect(usecases.completePhoneChange(id, sub)).resolves.toEqual({ keycloakUserId: sub });
      const saved = profiles.rows.get(sub)!;
      expect(saved.phone).toBe('+573004445566');
      expect(saved.phoneDigits).toBe('573004445566');
      expect(saved.phoneVerified).toBe(true);
      expect(saved.verificationCodeHash).toBeUndefined();
      expect(pendings.rows.get(id)!.completedAt).toBeTruthy();
    } finally {
      vi.unstubAllGlobals();
      if (originalEndpoint === undefined) delete process.env.WHATSAPP_EVENTS_ENDPOINT;
      else process.env.WHATSAPP_EVENTS_ENDPOINT = originalEndpoint;
    }
  });

  it('no revela ni permite completar el cambio de otro usuario', async () => {
    const originalEndpoint = process.env.WHATSAPP_EVENTS_ENDPOINT;
    process.env.WHATSAPP_EVENTS_ENDPOINT = 'http://bot.local/events';
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true }) as Response));
    try {
      const { id } = await usecases.changePhone({ keycloakUserId: sub, phone: '+573004445566' });
      await pendings.markAsVerified(id);

      expect(await usecases.getPhoneChangeStatus(id, 'intruso')).toEqual({
        verified: false,
        completed: false,
        expired: true,
        codeExpired: true,
      });
      await expect(usecases.completePhoneChange(id, 'intruso')).rejects.toMatchObject({
        details: { code: 'NO_PENDING_REGISTRATION' },
      });
      expect(profiles.rows.get(sub)!.phone).toBe('+573001112233');
      expect(pendings.rows.get(id)!.completedAt).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
      if (originalEndpoint === undefined) delete process.env.WHATSAPP_EVENTS_ENDPOINT;
      else process.env.WHATSAPP_EVENTS_ENDPOINT = originalEndpoint;
    }
  });

  it('save no reenvía invitación si el teléfono no cambia', async () => {
    const originalEndpoint = process.env.WHATSAPP_EVENTS_ENDPOINT;
    process.env.WHATSAPP_EVENTS_ENDPOINT = 'http://bot.local/events';
    const fetchSpy = vi.fn(async () => ({ ok: true }) as Response);
    vi.stubGlobal('fetch', fetchSpy);

    try {
      const saved = await usecases.save({
        keycloakUserId: sub,
        phone: '+573001112233',
        name: 'Ana Maria',
      });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(saved.inviteSentAt).toBe('2026-01-01T00:00:00.000Z');
      expect(saved.phoneVerified).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      if (originalEndpoint === undefined) delete process.env.WHATSAPP_EVENTS_ENDPOINT;
      else process.env.WHATSAPP_EVENTS_ENDPOINT = originalEndpoint;
    }
  });
});
