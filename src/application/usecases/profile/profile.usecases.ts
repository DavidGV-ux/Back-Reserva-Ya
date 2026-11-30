import { createHash, randomBytes, randomInt } from 'node:crypto';
import { UserProfileRepository, PendingRegistrationRepository } from '../../../domain/ports/repositories';
import { UserProfile, PendingRegistration } from '../../../domain/entities';
import { ConflictError, ValidationError } from '../../../shared/errors';
import { normalizePhoneE164 } from '../../../shared/phone';
import { buildVerificationToken, decryptSecret, encryptSecret } from '../../../shared/crypto';
import { publishPhoneVerificationCode, publishUserInvite } from '../../../entrypoints/http/whatsapp-events';

const CODE_TTL_MS = 10 * 60 * 1000; // 10 min
const RESEND_COOLDOWN_MS = 4 * 60 * 1000; // 4 min
const MAX_ATTEMPTS = 5;

export class ProfileUseCases {
  constructor(
    private readonly repos: {
      userProfiles: UserProfileRepository;
      pendingRegistrations: PendingRegistrationRepository;
    },
  ) {}

  async get(keycloakUserId: string): Promise<UserProfile | null> {
    return this.repos.userProfiles.findByKeycloakUserId(keycloakUserId);
  }

  async findByPhone(phone: string): Promise<UserProfile | null> {
    const digits = phone.replace(/[^0-9]/g, '');
    return this.repos.userProfiles.findByPhone(digits);
  }

  async getVerificationByToken(token: string): Promise<UserProfile | null> {
    return this.repos.userProfiles.findByVerificationToken(token);
  }

  async remove(keycloakUserId: string): Promise<boolean> {
    return this.repos.userProfiles.deleteByKeycloakUserId(keycloakUserId);
  }

  /**
   * Guarda el teléfono del usuario ya verificado (después de completar el registro).
   * El teléfono es el que dispara el envío de la invitación de WhatsApp.
   */
  async save(input: {
    keycloakUserId: string;
    phone: string;
    city?: string;
    name?: string;
    email?: string;
  }): Promise<UserProfile> {
    const phone = normalizePhoneE164(input.phone);
    if (!phone) {
      throw new ValidationError('phone is not a valid E.164 number', { phone: input.phone });
    }
    const city = String(input.city ?? '').trim();
    const phoneDigits = phone.replace(/[^0-9]/g, '');
    const existing = await this.repos.userProfiles.findByKeycloakUserId(input.keycloakUserId);
    const phoneUnchanged = Boolean(existing && existing.phoneDigits === phoneDigits);

    const profile: UserProfile = {
      keycloakUserId: input.keycloakUserId,
      phone,
      phoneDigits,
      city,
      name: input.name,
      email: input.email,
      phoneVerified: phoneUnchanged ? existing?.phoneVerified : undefined,
      updatedAt: new Date().toISOString(),
      createdAt: existing?.createdAt ?? new Date().toISOString(),
    };

    // El mismo teléfono no dispara otra invitación: conserva la ya enviada.
    if (existing && (phoneUnchanged || existing.inviteSentAt)) {
      if (existing.inviteSentAt) profile.inviteSentAt = existing.inviteSentAt;
    } else {
      const sent = await this.#sendInvite(profile);
      if (sent) profile.inviteSentAt = new Date().toISOString();
    }

    await this.repos.userProfiles.upsert(profile);
    return profile;
  }

  /**
   * Paso 1 del registro: valida los datos, genera el código de 6 dígitos y lo
   * guarda en pending_registrations (TTL 30 min). NO crea usuario en Keycloak
   * ni guarda nada en user_profiles hasta verificar WhatsApp.
   * El código se entrega SOLO al bot de WhatsApp (fuera de banda), nunca al cliente.
   *
   * Reintentos: si el mismo usuario (mismo email + contraseña) vuelve a
   * registrarse con el mismo teléfono y aún no está verificado, se REANUDA el
   * registro pendiente (mismo id y código vigente, o código nuevo si expiró)
   * sin aplicar cooldown. Así la página nunca queda atascada: puede volver a
   * escanear el QR o corregir el número (teléfono distinto => registro nuevo).
   */
  async requestCode(input: {
    email: string;
    phone: string;
    city?: string;
    firstName: string;
    lastName: string;
    password: string;
  }): Promise<{
    id: string;
    code: string;
    verificationToken: string;
    retryAfterSeconds: number;
    alreadyVerified?: boolean;
  }> {
    const phone = normalizePhoneE164(input.phone);
    if (!phone) {
      throw new ValidationError('phone is not a valid E.164 number', { phone: input.phone });
    }
    const phoneDigits = phone.replace(/[^0-9]/g, '');
    const email = input.email.toLowerCase().trim();

    // Si ya hay un pending para este teléfono, decidir: reanudar, limpiar o cooldown.
    const existingPending = await this.repos.pendingRegistrations.findByPhone(phoneDigits);
    if (existingPending) {
      if (existingPending.completedAt) {
        // Registro ya completado: limpiar y crear uno nuevo (el route ya validó
        // contra user_profiles/Keycloak).
        await this.repos.pendingRegistrations.deleteByPhone(phoneDigits);
      } else {
        const samePerson =
          existingPending.email === email &&
          decryptSecret(existingPending.passwordEncrypted) === input.password;
        if (samePerson && existingPending.phoneVerified === true) {
          // Verificado por WhatsApp pero no completado (p. ej. falló la creación
          // en Keycloak): devolver el id para que el route complete el registro.
          return {
            id: existingPending.id,
            code: '',
            verificationToken: '',
            retryAfterSeconds: 0,
            alreadyVerified: true,
          };
        }
        if (samePerson) {
          // Reintento legítimo: reanuda el mismo id sin cooldown, pero genera
          // un código nuevo para que el usuario pueda volver a enviarlo aunque
          // el anterior estuviera vencido o nadie lo recibiera.
          const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
          const codeHash = createHash('sha256').update(code).digest('hex');
          const now = Date.now();
          await this.repos.pendingRegistrations.deleteById(existingPending.id);
          await this.repos.pendingRegistrations.create({
            ...existingPending,
            email,
            phone,
            phoneDigits,
            code,
            codeHash,
            codeExpiresAt: new Date(now + CODE_TTL_MS).toISOString(),
            createdAt: new Date(now).toISOString(),
            phoneVerified: undefined,
            verificationAttempts: 0,
          });
          // El aviso por WhatsApp es best-effort: no bloquea la respuesta web.
          void publishPhoneVerificationCode({ phone, code, name: existingPending.firstName });
          return {
            id: existingPending.id,
            code,
            verificationToken: buildVerificationToken(existingPending.id, codeHash),
            retryAfterSeconds: 0,
          };
        }
        // Datos distintos para el mismo teléfono: mantener el cooldown anti-spam.
        const now = Date.now();
        const elapsed = now - new Date(existingPending.createdAt).getTime();
        if (elapsed < RESEND_COOLDOWN_MS) {
          throw new ConflictError('CODE_RATE_LIMITED', 'code recently sent, please wait', {
            retryAfterSeconds: Math.ceil((RESEND_COOLDOWN_MS - elapsed) / 1000),
          });
        }
        await this.repos.pendingRegistrations.deleteByPhone(phoneDigits);
      }
    }

    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const codeHash = createHash('sha256').update(code).digest('hex');
    const id = randomBytes(16).toString('hex');
    const now = Date.now();
    const registration: PendingRegistration = {
      id,
      email,
      phone,
      phoneDigits,
      firstName: input.firstName,
      lastName: input.lastName,
      city: input.city ?? '',
      passwordEncrypted: encryptSecret(input.password),
      code,
      codeHash,
      codeExpiresAt: new Date(now + CODE_TTL_MS).toISOString(),
      createdAt: new Date(now).toISOString(),
    };

    await this.repos.pendingRegistrations.create(registration);
    // Entrega fuera de banda: el código NUNCA se devuelve al navegador.
    // El aviso por WhatsApp es best-effort: no bloquea la respuesta web.
    void publishPhoneVerificationCode({ phone, code, name: input.firstName });

    return { id, code, verificationToken: buildVerificationToken(id, codeHash), retryAfterSeconds: 0 };
  }

  /**
   * Reenvía el código para un registro pendiente.
   * - Si no llega `phone`, se reutiliza el teléfono del registro pendiente
   *   (así el botón "Reenviar código" del frontend funciona sin enviar nada más).
   * - Si llega un teléfono DISTINTO (corregir número mal digitado), el cambio se
   *   aplica de inmediato sin esperar el cooldown.
   * - El cooldown de 4 min solo aplica al reenvío con el MISMO número.
   * En todos los casos se resetean los intentos fallidos (se recrea la fila).
   */
  async resendCode(input: {
    id: string;
    phone?: string;
  }): Promise<{ id: string; code: string; verificationToken: string; retryAfterSeconds: number }> {
    const existing = await this.repos.pendingRegistrations.findById(input.id);
    if (!existing) {
      throw new ValidationError('no pending registration', { code: 'NO_PENDING_REGISTRATION' });
    }
    if (existing.completedAt) {
      throw new ValidationError('registration already completed', { code: 'ALREADY_COMPLETED' });
    }

    const rawPhone = input.phone?.trim() ? input.phone : existing.phone;
    const phone = normalizePhoneE164(rawPhone);
    if (!phone) {
      throw new ValidationError('phone is not a valid E.164 number', { phone: rawPhone });
    }
    const phoneDigits = phone.replace(/[^0-9]/g, '');
    const changingNumber = phoneDigits !== existing.phoneDigits;

    if (changingNumber) {
      // Un número ya verificado pertenece a una cuenta: nunca se puede reclamar
      // desde un registro pendiente, aunque el cambio venga por "corregir número".
      const registered = await this.findByPhone(phone);
      if (registered?.phoneVerified) {
        throw new ConflictError('PHONE_TAKEN', 'phone is already registered');
      }
      // Evitar duplicar pendientes para el nuevo número. Si otro registro
      // pendiente ya usa ese teléfono con otro correo, no secuestrarlo.
      const conflict = await this.repos.pendingRegistrations.findByPhone(phoneDigits);
      if (conflict && !conflict.completedAt && conflict.id !== existing.id) {
        if (conflict.email === existing.email) {
          await this.repos.pendingRegistrations.deleteByPhone(phoneDigits);
        } else {
          throw new ConflictError('PHONE_TAKEN', 'phone is already in another pending registration');
        }
      }
    } else {
      const now = Date.now();
      const elapsed = now - new Date(existing.createdAt).getTime();
      if (elapsed < RESEND_COOLDOWN_MS) {
        throw new ConflictError('CODE_RATE_LIMITED', 'code recently sent, please wait', {
          retryAfterSeconds: Math.ceil((RESEND_COOLDOWN_MS - elapsed) / 1000),
        });
      }
    }

    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const codeHash = createHash('sha256').update(code).digest('hex');
    const updated: PendingRegistration = {
      ...existing,
      phone,
      phoneDigits,
      code,
      codeHash,
      codeExpiresAt: new Date(Date.now() + CODE_TTL_MS).toISOString(),
      createdAt: new Date(Date.now()).toISOString(),
      // Reenviar reinicia el flujo de verificación: limpiar estado previo.
      phoneVerified: undefined,
      verificationAttempts: 0,
    };

    await this.repos.pendingRegistrations.deleteById(existing.id);
    await this.repos.pendingRegistrations.create(updated);
    // El aviso por WhatsApp es best-effort: no bloquea la respuesta web.
    void publishPhoneVerificationCode({ phone, code, name: existing.firstName });

    return {
      id: updated.id,
      code,
      verificationToken: buildVerificationToken(updated.id, codeHash),
      retryAfterSeconds: 0,
    };
  }

  /**
   * Paso 2 del registro: valida el código de 6 dígitos enviado por WhatsApp.
   * Si es válido, MARCA el registro pendiente como verificado (pero aún no crea
   * el usuario en Keycloak ni en user_profiles).
   */
  async verifyCodeByPhone(input: { phone: string; code: string }): Promise<{ id: string; verified: boolean }> {
    const phoneDigits = input.phone.replace(/[^0-9]/g, '');
    const registration = await this.repos.pendingRegistrations.findByPhone(phoneDigits);
    return this.verifyPendingCode(registration, input.code);
  }

  /**
   * Valida el código de 6 dígitos contra un registro pendiente por su id.
   * Usado por el endpoint /verify-phone.
   */
  async verifyCodeById(input: { id: string; code: string }): Promise<{ id: string; verified: boolean }> {
    const registration = await this.repos.pendingRegistrations.findById(input.id);
    return this.verifyPendingCode(registration, input.code);
  }

  /**
   * Valida el código de 6 dígitos contra un registro pendiente por teléfono.
   * Usado por el webhook de WhatsApp. Retorna el id para completar el registro.
   */
  async verifyPendingByPhone(input: { phone: string; code: string }): Promise<{ id: string; verified: boolean }> {
    const phoneDigits = input.phone.replace(/[^0-9]/g, '');
    const registration = await this.repos.pendingRegistrations.findByPhone(phoneDigits);
    return this.verifyPendingCode(registration, input.code);
  }

  /**
   * Valida el token del deep link (enviado por el propio usuario desde su
   * WhatsApp). El token está ligado al teléfono del pending: otro número no
   * puede usarlo para verificar la cuenta.
   */
  async verifyVerificationTokenByPhone(input: {
    phone: string;
    token: string;
  }): Promise<{ id: string; verified: boolean }> {
    const phoneDigits = input.phone.replace(/[^0-9]/g, '');
    const registration = await this.repos.pendingRegistrations.findByPhone(phoneDigits);
    if (!registration) {
      throw new ValidationError('no pending registration', { code: 'NO_PENDING_REGISTRATION' });
    }
    // Reenviar el mismo mensaje tras una verificación previa es idempotente.
    if (registration.phoneVerified === true) {
      return this.verifyCodeHash(registration, registration.codeHash);
    }
    const expected = buildVerificationToken(registration.id, registration.codeHash);
    const hash = input.token.trim() === expected ? registration.codeHash : 'invalid-token';
    return this.verifyCodeHash(registration, hash);
  }

  /**
   * Obtiene un registro pendiente por su id (para polling de estado).
   */
  async getPendingById(id: string): Promise<PendingRegistration | null> {
    return this.repos.pendingRegistrations.findById(id);
  }

  private async verifyPendingCode(
    registration: PendingRegistration | null,
    code: string,
  ): Promise<{ id: string; verified: boolean }> {
    return this.verifyCodeHash(registration, createHash('sha256').update(code.trim()).digest('hex'));
  }

  private async verifyCodeHash(
    registration: PendingRegistration | null,
    hash: string,
  ): Promise<{ id: string; verified: boolean }> {
    if (!registration) {
      throw new ValidationError('no pending registration', { code: 'NO_PENDING_REGISTRATION' });
    }
    // Reenviar el mensaje tras completar el registro es idempotente: el bot
    // debe poder enviar la confirmación aunque Meta reintente el webhook.
    if (registration.completedAt) {
      return { id: registration.id, verified: true };
    }
    // Ya verificado pero no completado (p. ej. falló la creación en Keycloak):
    // reenviar el mismo mensaje por WhatsApp no debe quedar en "código inválido";
    // se permite continuar para completar el registro.
    if (registration.phoneVerified === true) {
      return { id: registration.id, verified: true };
    }
    if (new Date(registration.codeExpiresAt).getTime() < Date.now()) {
      throw new ValidationError('code expired', { code: 'CODE_EXPIRED' });
    }
    const attempts = (registration as any).verificationAttempts ?? 0;
    if (attempts >= MAX_ATTEMPTS) {
      throw new ValidationError('too many attempts', { code: 'TOO_MANY_ATTEMPTS' });
    }
    if (hash !== registration.codeHash) {
      await this.repos.pendingRegistrations.incrementAttempts(registration.id, attempts + 1);
      throw new ValidationError('invalid code', { code: 'INVALID_CODE' });
    }

    // Marcar como verificado (limpiar hash para que no se pueda reusar).
    await this.repos.pendingRegistrations.markAsVerified(registration.id);

    return { id: registration.id, verified: true };
  }

  /**
   * Paso 3 del registro: crea el usuario en Keycloak y en user_profiles
   * SOLO si el registro pendiente está verificado.
   */
  async completeRegistration(input: {
    id: string;
    identity: {
      createUser: (input: {
        username: string;
        email: string;
        firstName: string;
        lastName: string;
        temporaryPassword: string;
        persistentPassword: boolean;
        requiredActions: string[];
        enabled: boolean;
      }) => Promise<{ sub: string }>;
    };
  }): Promise<{ keycloakUserId: string }> {
    const registration = await this.repos.pendingRegistrations.findById(input.id);
    if (!registration) {
      throw new ValidationError('no pending registration', { code: 'NO_PENDING_REGISTRATION' });
    }
    // Idempotencia: si el registro ya se completó, devolver el usuario creado
    // (por ejemplo, si el webhook reintenta la llamada).
    if (registration.completedAt && registration.keycloakUserId) {
      return { keycloakUserId: registration.keycloakUserId };
    }
    if (!(registration as any).phoneVerified || (registration as any).codeHash !== '') {
      throw new ValidationError('phone not verified', { code: 'PHONE_NOT_VERIFIED' });
    }

    const username = `ry-${randomBytes(4).toString('hex')}`;
    const created = await input.identity.createUser({
      username,
      email: registration.email,
      firstName: registration.firstName,
      lastName: registration.lastName,
      temporaryPassword: decryptSecret(registration.passwordEncrypted),
      persistentPassword: true,
      requiredActions: [],
      enabled: true, // ya está verificado por WhatsApp
    });

    const profile: UserProfile = {
      keycloakUserId: created.sub,
      phone: registration.phone,
      phoneDigits: registration.phoneDigits,
      city: registration.city,
      name: registration.firstName,
      email: registration.email,
      phoneVerified: true,
      updatedAt: new Date().toISOString(),
      createdAt: registration.createdAt,
    };
    await this.repos.userProfiles.upsert(profile);

    // Marcar como completado antes de la invitación: el polling del Front no
    // debe esperar al envío por WhatsApp para iniciar sesión. El TTL limpia
    // este registro después.
    await this.repos.pendingRegistrations.markCompleted(input.id, {
      keycloakUserId: created.sub,
      completedAt: new Date().toISOString(),
    });

    // Enviar invitación de bienvenida por WhatsApp (best-effort).
    const sent = await this.#sendInvite(profile);
    if (sent) {
      await this.repos.userProfiles.upsert({
        ...profile,
        inviteSentAt: new Date().toISOString(),
      });
    }

    return { keycloakUserId: created.sub };
  }

  /**
   * Verifica el código de 6 dígitos contra un usuario ya existente (flujo
   * legacy: cambiar teléfono de un usuario ya registrado).
   */
  async verifyCode(input: { keycloakUserId: string; code: string }): Promise<UserProfile> {
    const existing = await this.repos.userProfiles.findByKeycloakUserId(input.keycloakUserId);
    return this.verifyAndMark(existing, input.code);
  }

  private async verifyAndMark(profile: UserProfile | null, code: string): Promise<UserProfile> {
    if (!profile || !profile.verificationCodeHash || !profile.codeExpiresAt) {
      throw new ValidationError('no verification pending', { code: 'NO_PENDING_CODE' });
    }
    if (profile.phoneVerified) {
      return profile;
    }
    if (new Date(profile.codeExpiresAt).getTime() < Date.now()) {
      throw new ValidationError('code expired', { code: 'CODE_EXPIRED' });
    }
    const attempts = profile.verificationAttempts ?? 0;
    if (attempts >= MAX_ATTEMPTS) {
      throw new ValidationError('too many attempts', { code: 'TOO_MANY_ATTEMPTS' });
    }
    const hash = createHash('sha256').update(code.trim()).digest('hex');
    if (hash !== profile.verificationCodeHash) {
      await this.repos.userProfiles.upsert({
        ...profile,
        verificationAttempts: attempts + 1,
        updatedAt: new Date().toISOString(),
      });
      throw new ValidationError('invalid code', { code: 'INVALID_CODE' });
    }
    const verified: UserProfile = {
      ...profile,
      phoneVerified: true,
      verificationCodeHash: undefined,
      codeExpiresAt: undefined,
      verificationToken: undefined,
      verificationAttempts: 0,
      updatedAt: new Date().toISOString(),
    };
    const sent = await this.#sendInvite(verified);
    if (sent) verified.inviteSentAt = new Date().toISOString();
    await this.repos.userProfiles.upsert(verified);
    return verified;
  }

  /**
   * Inicia el cambio de teléfono de un usuario autenticado. El código viaja
   * SOLO por WhatsApp: al cliente se le devuelve un token de verificación.
   */
  async changePhone(input: {
    keycloakUserId: string;
    phone: string;
    city?: string;
    name?: string;
    email?: string;
  }): Promise<{ id: string; verificationToken: string; retryAfterSeconds: number }> {
    const phone = normalizePhoneE164(input.phone);
    if (!phone) {
      throw new ValidationError('phone is not a valid E.164 number', { phone: input.phone });
    }
    const existing = await this.repos.userProfiles.findByKeycloakUserId(input.keycloakUserId);
    if (!existing) {
      throw new ValidationError('user not found', { code: 'USER_NOT_FOUND' });
    }
    const phoneDigits = phone.replace(/[^0-9]/g, '');
    const profileWithPhone = await this.repos.userProfiles.findByPhone(phoneDigits);
    if (profileWithPhone && profileWithPhone.keycloakUserId !== input.keycloakUserId) {
      throw new ConflictError('PHONE_TAKEN', 'phone is already in use');
    }
    const pendingWithPhone = await this.repos.pendingRegistrations.findByPhone(phoneDigits);
    if (pendingWithPhone && pendingWithPhone.keycloakUserId !== input.keycloakUserId) {
      throw new ConflictError('PHONE_TAKEN', 'phone is already in another verification');
    }
    await this.repos.pendingRegistrations.deleteByPhone(phoneDigits);

    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const codeHash = createHash('sha256').update(code).digest('hex');
    const id = randomBytes(16).toString('hex');
    const now = Date.now();
    const firstName = existing.name ?? input.name ?? '';
    const registration: PendingRegistration = {
      id,
      email: existing.email ?? input.email ?? '',
      phone,
      phoneDigits,
      firstName,
      lastName: '',
      city: input.city ?? existing.city ?? '',
      passwordEncrypted: '', // no se revalida la contraseña
      codeHash,
      codeExpiresAt: new Date(now + CODE_TTL_MS).toISOString(),
      createdAt: new Date(now).toISOString(),
      keycloakUserId: input.keycloakUserId,
    };
    await this.repos.pendingRegistrations.create(registration);
    await publishPhoneVerificationCode({ phone, code, name: firstName });

    return { id, verificationToken: buildVerificationToken(id, codeHash), retryAfterSeconds: 0 };
  }

  /**
   * Estado del cambio de teléfono para el dueño del pending. Un id ajeno o
   * inexistente se reporta como expirado para no revelar pendientes de otros.
   */
  async getPhoneChangeStatus(
    id: string,
    keycloakUserId: string,
  ): Promise<{ verified: boolean; completed: boolean; expired: boolean; codeExpired: boolean }> {
    const pending = await this.repos.pendingRegistrations.findById(id);
    if (!pending || pending.keycloakUserId !== keycloakUserId) {
      return { verified: false, completed: false, expired: true, codeExpired: true };
    }
    const verified = pending.phoneVerified === true;
    const completed = Boolean(pending.completedAt);
    const codeExpired =
      !verified &&
      !completed &&
      Boolean(pending.codeExpiresAt) &&
      new Date(pending.codeExpiresAt).getTime() < Date.now();
    return { verified, completed, expired: false, codeExpired };
  }

  /**
   * Aplica el teléfono ya verificado al perfil existente y cierra el pending.
   */
  async completePhoneChange(
    id: string,
    keycloakUserId: string,
  ): Promise<{ keycloakUserId: string }> {
    const pending = await this.repos.pendingRegistrations.findById(id);
    if (!pending || pending.keycloakUserId !== keycloakUserId) {
      throw new ValidationError('phone change not found', { code: 'NO_PENDING_REGISTRATION' });
    }
    if (pending.phoneVerified !== true || pending.codeHash !== '') {
      throw new ValidationError('phone not verified', { code: 'PHONE_NOT_VERIFIED' });
    }
    const existing = await this.repos.userProfiles.findByKeycloakUserId(keycloakUserId);
    if (!existing) {
      throw new ValidationError('user not found', { code: 'USER_NOT_FOUND' });
    }
    await this.repos.userProfiles.upsert({
      ...existing,
      phone: pending.phone,
      phoneDigits: pending.phoneDigits,
      phoneVerified: true,
      verificationCodeHash: undefined,
      codeExpiresAt: undefined,
      codeSentAt: undefined,
      verificationAttempts: 0,
      verificationToken: undefined,
      updatedAt: new Date().toISOString(),
    });
    await this.repos.pendingRegistrations.markCompleted(id, {
      keycloakUserId,
      completedAt: new Date().toISOString(),
    });
    return { keycloakUserId };
  }

  /**
   * Recuperación de contraseña: el código viaja solo por WhatsApp al número
   * ya verificado del perfil. Si el número no existe, responde igual para no
   * revelar qué cuentas están registradas.
   */
  async requestPasswordReset(phone: string): Promise<{ retryAfterSeconds: number }> {
    const normalized = normalizePhoneE164(phone);
    if (!normalized) {
      throw new ValidationError('phone is not a valid E.164 number', { phone });
    }
    const profile = await this.repos.userProfiles.findByPhone(normalized.replace(/[^0-9]/g, ''));
    if (!profile?.phoneVerified) return { retryAfterSeconds: 0 };

    const lastSentAt = profile.codeSentAt ? new Date(profile.codeSentAt).getTime() : 0;
    const elapsed = Date.now() - lastSentAt;
    if (lastSentAt && elapsed < RESEND_COOLDOWN_MS) {
      throw new ConflictError('CODE_RATE_LIMITED', 'code recently sent, please wait', {
        retryAfterSeconds: Math.ceil((RESEND_COOLDOWN_MS - elapsed) / 1000),
      });
    }

    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const now = new Date();
    await this.repos.userProfiles.upsert({
      ...profile,
      verificationCodeHash: createHash('sha256').update(code).digest('hex'),
      codeExpiresAt: new Date(now.getTime() + CODE_TTL_MS).toISOString(),
      codeSentAt: now.toISOString(),
      verificationAttempts: 0,
      updatedAt: now.toISOString(),
    });
    await publishPhoneVerificationCode({ phone: normalized, code, name: profile.name, channel: 'reset' });
    return { retryAfterSeconds: Math.ceil(RESEND_COOLDOWN_MS / 1000) };
  }

  async verifyPasswordResetCode(input: { phone: string; code: string }): Promise<{ ok: true }> {
    await this.#assertResetCode(await this.#resetProfile(input.phone), input.code);
    return { ok: true };
  }

  async confirmPasswordReset(input: {
    phone: string;
    code: string;
    password: string;
    identity: { resetPassword(sub: string, password: string): Promise<void> };
  }): Promise<{ ok: true }> {
    const profile = await this.#resetProfile(input.phone);
    await this.#assertResetCode(profile, input.code);
    await input.identity.resetPassword(profile.keycloakUserId, input.password);
    await this.repos.userProfiles.upsert({
      ...profile,
      verificationCodeHash: undefined,
      codeExpiresAt: undefined,
      codeSentAt: undefined,
      verificationAttempts: 0,
      updatedAt: new Date().toISOString(),
    });
    return { ok: true };
  }

  async #resetProfile(phone: string): Promise<UserProfile> {
    const normalized = normalizePhoneE164(phone);
    if (!normalized) {
      throw new ValidationError('phone is not a valid E.164 number', { phone });
    }
    const profile = await this.repos.userProfiles.findByPhone(normalized.replace(/[^0-9]/g, ''));
    if (!profile?.phoneVerified) {
      throw new ValidationError('invalid code', { code: 'INVALID_CODE' });
    }
    return profile;
  }

  async #assertResetCode(profile: UserProfile, code: string): Promise<void> {
    if (!profile.verificationCodeHash || !profile.codeExpiresAt) {
      throw new ValidationError('no reset code pending', { code: 'INVALID_CODE' });
    }
    if (new Date(profile.codeExpiresAt).getTime() < Date.now()) {
      throw new ValidationError('code expired', { code: 'CODE_EXPIRED' });
    }
    const attempts = profile.verificationAttempts ?? 0;
    if (attempts >= MAX_ATTEMPTS) {
      throw new ValidationError('too many attempts', { code: 'TOO_MANY_ATTEMPTS' });
    }
    const hash = createHash('sha256').update(code.trim()).digest('hex');
    if (hash !== profile.verificationCodeHash) {
      await this.repos.userProfiles.upsert({
        ...profile,
        verificationAttempts: attempts + 1,
        updatedAt: new Date().toISOString(),
      });
      throw new ValidationError('invalid code', { code: 'INVALID_CODE' });
    }
  }

  async #sendInvite(profile: UserProfile): Promise<boolean> {
    try {
      return await publishUserInvite({
        phone: profile.phone,
        name: profile.name,
        city: profile.city,
      });
    } catch {
      return false;
    }
  }
}
