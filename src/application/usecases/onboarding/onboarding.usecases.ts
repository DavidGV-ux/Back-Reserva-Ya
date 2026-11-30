import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../../shared/errors';
import { containsInappropriateText } from '../../../shared/text';
import {
  defaultWeeklySchedule,
  normalizeWeeklySchedule,
  Professional,
  ProfessionalInvitation,
  Tenant,
  TenantUser,
} from '../../../domain/entities';
import {
  PlanRepository,
  ProfessionalInvitationRepository,
  ProfessionalRepository,
  ServiceRepository,
  TenantRepository,
  TenantUserRepository,
  UserProfileRepository,
} from '../../../domain/ports/repositories';
import { IdentityGateway } from '../../../domain/ports/gateways';
import { normalizePhoneE164 } from '../../../shared/phone';
import { hexId, uuid } from '../../../shared/id';
import { createHash, randomBytes } from 'node:crypto';

export interface Actor {
  keycloakUserId: string;
  email?: string;
  name?: string;
  preferredUsername?: string;
}

type ProfessionalInput = {
  name: string;
  lastName?: string;
  title?: string;
  avatarUrl?: string;
  serviceIds: string[];
  email: string;
  phone?: string;
  weeklySchedule?: Record<string, Array<{ start: string; end: string }>>;
};

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const normalizeTenantName = (name: string): string =>
  name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');

const hashLifecycleToken = (token: string): string =>
  createHash('sha256').update(token).digest('hex');

const SETTING_RANGES: Partial<Record<keyof Tenant['settings'], readonly [number, number]>> = {
  slotGranularityMinutes: [1, 1440],
  cancellationToleranceHours: [0, 720],
  paymentTimeoutMinutes: [1, 1440],
  advancePaymentPercentage: [0, 100],
  reminderHours: [0, 720],
};
const ALLOWED_SETTING_KEYS: ReadonlySet<string> = new Set([
  ...Object.keys(SETTING_RANGES),
  'bookingMode',
  'capacityPerSlot',
  'preferredNotificationChannel',
  'defaultLanguage',
  'activeLanguages',
]);

function sanitizeSettings(input: Partial<Tenant['settings']>): Partial<Tenant['settings']> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (!ALLOWED_SETTING_KEYS.has(key) || value === undefined) continue;
    const range = SETTING_RANGES[key as keyof Tenant['settings']];
    if (range) {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new ValidationError('invalid setting value', { setting: key });
      }
      result[key] = Math.min(range[1], Math.max(range[0], value));
    } else {
      result[key] = value;
    }
  }
  return result as Partial<Tenant['settings']>;
}

export class OnboardingUseCases {
  constructor(
    private readonly deps: {
      tenants: TenantRepository;
      plans: PlanRepository;
      services: ServiceRepository;
      professionals: ProfessionalRepository;
      tenantUsers: TenantUserRepository;
      userProfiles: UserProfileRepository;
      invitations: ProfessionalInvitationRepository;
      identity: IdentityGateway;
    },
  ) {}

  /**
   * Alta self-service de un negocio (plan básico) por un usuario autenticado.
   * Crea el tenant, vincula al usuario como `owner` y solicita el rol `ry_owner`
   * en el Identity Provider para que la UI desbloquee el dashboard de owner.
   */
  async onboardTenant(input: {
    actor: Actor;
    slug: string;
    name: string;
    category?: Tenant['category'];
    tagline?: string;
    description?: string;
    timezone?: string;
    country?: string;
    city?: string;
    currency: 'COP' | 'USD';
    phone?: string;
    address?: string;
    legal?: { acceptedAt: string; version: string };
    logoUrl?: string;
    coverUrl?: string;
    settings?: Partial<Tenant['settings']>;
  }): Promise<{ tenant: Tenant; ownerRoleGranted: boolean }> {
    if (!SLUG_RE.test(input.slug)) {
      throw new ValidationError('slug must be kebab-case', { slug: input.slug });
    }
    if (!input.name?.trim()) {
      throw new ValidationError('name is required');
    }
    const publicTexts = [input.name, input.tagline, input.description, input.address];
    if (publicTexts.some(containsInappropriateText)) {
      throw new ValidationError('texto inapropiado en los datos del negocio');
    }
    await this.assertNameAvailableForOwner(input.actor.keycloakUserId, input.name);
    if (await this.deps.tenants.findBySlug(input.slug)) {
      throw new ConflictError('SLUG_TAKEN', `slug ${input.slug} is already used`);
    }

    const plan = await this.deps.plans.findByCode('basico');
    if (!plan || !plan.active) throw new NotFoundError('Plan', 'basico');

    const now = new Date().toISOString();
    const mergedSettings: Tenant['settings'] = {
      slotGranularityMinutes: 15,
      cancellationToleranceHours: 24,
      paymentTimeoutMinutes: 15,
      advancePaymentPercentage: 30,
      preferredNotificationChannel: 'whatsapp',
      defaultLanguage: 'es',
      activeLanguages: ['es', 'en'],
      reminderHours: 24,
    };
    if (input.settings) {
      Object.assign(mergedSettings, sanitizeSettings(input.settings));
    }
    const tenant: Tenant = {
      id: hexId(),
      tenantId: input.slug,
      slug: input.slug,
      planId: plan.code,
      name: input.name.trim(),
      tagline: input.tagline ?? '',
      description: input.description ?? '',
      timezone: input.timezone ?? 'America/Bogota',
      currency: input.currency,
      country: input.country,
      category: input.category ?? 'other',
      city: input.city,
      address: input.address,
      phone: input.phone,
      legalAcceptance: input.legal,
      logoUrl: input.logoUrl,
      coverUrl: input.coverUrl,
      settings: mergedSettings,
      bookingStatus: 'active',
      version: 1,
    };
    await this.deps.tenants.create(tenant, input.actor.keycloakUserId);

    const membership: TenantUser = {
      tenantId: tenant.tenantId,
      keycloakUserId: input.actor.keycloakUserId,
      role: 'owner',
      status: 'active',
      syncedAt: now,
    };
    await this.deps.tenantUsers.createOrUpdate(membership);

    try {
      await this.deps.identity.ensureRealmRole(input.actor.keycloakUserId, 'ry_owner');
    } catch {
      // La creación del negocio no debe fallar si el IdP no puede sincronizar roles.
      return { tenant, ownerRoleGranted: false };
    }

    return { tenant, ownerRoleGranted: true };
  }

  /** Solicita archivar/eliminar enviando un enlace de confirmación al correo del dueño. */
  async requestLifecycleChange(input: {
    actor: Actor;
    tenantId: string;
    action: 'archive' | 'delete';
    frontBaseUrl: string;
  }): Promise<{ expiresAt: string }> {
    await this.assertOwner(input.tenantId, input.actor.keycloakUserId);
    const tenant = await this.deps.tenants.findById(input.tenantId);
    if (!tenant || (tenant.status && tenant.status !== 'active')) {
      throw new ConflictError('TENANT_NOT_ACTIVE', `tenant ${input.tenantId} is not active`);
    }
    const identityUser = await this.deps.identity.findBySub(input.actor.keycloakUserId);
    if (!identityUser?.email && !input.actor.email) {
      throw new ValidationError('EMAIL_REQUIRED', { field: 'email' });
    }

    const token = randomBytes(24).toString('base64url');
    const expiresAt = new Date(Date.now() + 15 * 60_000).toISOString();
    await this.deps.tenants.setLifecycleRequest(
      input.tenantId,
      { action: input.action, tokenHash: hashLifecycleToken(token), expiresAt },
      input.actor.keycloakUserId,
    );

    const redirect = new URL(`${input.frontBaseUrl.replace(/\/$/, '')}/app`);
    redirect.searchParams.set('tenantAction', token);
    redirect.searchParams.set('tenantId', input.tenantId);
    try {
      await this.deps.identity.sendVerifyEmail(input.actor.keycloakUserId, redirect.toString());
    } catch {
      await this.deps.tenants.setLifecycleRequest(input.tenantId, null, input.actor.keycloakUserId);
      throw new ValidationError('EMAIL_SEND_FAILED', { channel: 'email' });
    }
    return { expiresAt };
  }

  /** Confirma el cambio de estado con el token enviado al correo registrado. */
  async confirmLifecycleChange(input: {
    actor: Actor;
    tenantId: string;
    token: string;
  }): Promise<{ status: 'archived' | 'deleted' }> {
    await this.assertOwner(input.tenantId, input.actor.keycloakUserId);
    const tenant = await this.deps.tenants.findById(input.tenantId);
    const request = tenant?.lifecycleRequest;
    if (!request || request.tokenHash !== hashLifecycleToken(input.token)) {
      throw new ValidationError('LIFECYCLE_TOKEN_INVALID', { field: 'tenantAction' });
    }
    if (new Date(request.expiresAt).getTime() < Date.now()) {
      throw new ValidationError('LIFECYCLE_TOKEN_EXPIRED', { field: 'tenantAction' });
    }
    const status = request.action === 'archive' ? 'archived' : 'deleted';
    const updated = await this.deps.tenants.applyLifecycle(
      input.tenantId,
      status,
      input.actor.keycloakUserId,
    );
    return { status: (updated.status as 'archived' | 'deleted') ?? request.action };
  }

  /** El dueño crea una cuenta nueva con clave temporal y verificación por WhatsApp. */
  async createProfessional(args: {
    actor: Actor;
    tenantId: string;
    professional: ProfessionalInput;
  }): Promise<{
    professional: {
      id: string;
      tenantId: string;
      name: string;
      keycloakUserId: string;
    };
    temporaryPassword: string;
  }> {
    const { tenantId, actor } = args;
    const input = args.professional;
    const email = input.email?.toLowerCase();
    if (!email?.includes('@')) {
      throw new ValidationError('a valid email is required to create a professional');
    }
    if (!input.name?.trim()) throw new ValidationError('name is required');
    if (!input.lastName?.trim()) throw new ValidationError('lastName is required');
    if (!normalizePhoneE164(input.phone)) throw new ValidationError('phone is required');
    if (!input.serviceIds.length) {
      throw new ValidationError('at least one serviceId is required');
    }
    for (const sid of new Set(input.serviceIds)) {
      const svc = await this.deps.services.findById(tenantId, sid);
      if (!svc) throw new NotFoundError('Service', sid);
    }

    if (await this.deps.identity.findByEmail(email)) {
      throw new ConflictError(
        'ACCOUNT_ALREADY_EXISTS',
        `${email} already has an account; invite it instead`,
      );
    }

    const invitedPhone = normalizePhoneE164(input.phone)!;
    const phoneDigits = invitedPhone.replace(/\D/g, '');
    const byPhone = await this.deps.userProfiles.findByPhone(phoneDigits);
    if (byPhone) {
      throw new ConflictError('PHONE_TAKEN', `${invitedPhone} is already registered`);
    }

    // La clave temporal se devuelve una sola vez (no se guarda) y Keycloak
    // obliga a cambiarla en el primer login.
    const temporaryPassword = tempPassword();
    const created = await this.deps.identity.createUser({
      username: `ry-${randomBytes(4).toString('hex')}`,
      email,
      firstName: input.name.trim(),
      lastName: input.lastName.trim(),
      temporaryPassword,
      requiredActions: ['UPDATE_PASSWORD'],
    });
    const professional = await this.linkProfessional({
      tenantId,
      keycloakUserId: created.sub,
      name: `${input.name.trim()} ${input.lastName.trim()}`,
      title: input.title,
      avatarUrl: input.avatarUrl,
      serviceIds: input.serviceIds,
      weeklySchedule: input.weeklySchedule,
      phone: input.phone,
      actor: actor.keycloakUserId,
    });

    const now = new Date().toISOString();
    await this.deps.userProfiles.upsert({
      keycloakUserId: created.sub,
      phone: invitedPhone,
      phoneDigits,
      name: professional.name,
      email,
      phoneVerified: false,
      createdAt: now,
      updatedAt: now,
    });

    return { professional, temporaryPassword };
  }

  /** El dueño invita a una cuenta existente: sin clave, sin teléfono y sin alta anticipada. */
  async inviteProfessional(args: {
    actor: Actor;
    tenantId: string;
    professional: { email: string; title?: string; serviceIds: string[]; weeklySchedule?: Record<string, Array<{ start: string; end: string }>> };
  }): Promise<{ invitation: { id: string; status: 'pending' }; name: string }> {
    const { tenantId } = args;
    const input = args.professional;
    const email = input.email?.toLowerCase();
    if (!email?.includes('@')) {
      throw new ValidationError('a valid email is required to invite a professional');
    }
    if (!input.serviceIds.length) {
      throw new ValidationError('at least one serviceId is required');
    }
    for (const sid of new Set(input.serviceIds)) {
      const svc = await this.deps.services.findById(tenantId, sid);
      if (!svc) throw new NotFoundError('Service', sid);
    }

    const existing = await this.deps.identity.findByEmail(email);
    if (!existing?.sub) {
      throw new ConflictError(
        'ACCOUNT_NOT_FOUND',
        `${email} has no account; create the professional instead`,
      );
    }
    const sub = existing.sub;
    const alreadyLinked = await this.deps.professionals.findByKeycloakUserId(tenantId, sub);
    if (alreadyLinked) {
      throw new ConflictError(
        'PROFESSIONAL_ALREADY_LINKED',
        `A professional linked to ${email} already exists in tenant ${tenantId}`,
      );
    }
    const pending = await this.deps.invitations.findPendingByUserAndTenant(sub, tenantId);
    if (pending) return { invitation: { id: pending.id, status: 'pending' }, name: this.invitationName(existing) };

    const tenant = await this.deps.tenants.findById(tenantId);
    const invitation: ProfessionalInvitation = {
      id: uuid(),
      tenantId,
      businessName: tenant?.name ?? tenantId,
      keycloakUserId: sub,
      email,
      name: this.invitationName(existing),
      ...(input.title ? { title: input.title } : {}),
      serviceIds: input.serviceIds,
      ...(input.weeklySchedule ? { weeklySchedule: input.weeklySchedule } : {}),
      status: 'pending',
      createdAt: new Date().toISOString(),
    };
    await this.deps.invitations.create(invitation);
    return { invitation: { id: invitation.id, status: 'pending' }, name: invitation.name };
  }

  private invitationName(user: { firstName?: string; lastName?: string; username: string }): string {
    const name = `${user.firstName ?? ''} ${user.lastName ?? ''}`.trim();
    return name || user.username;
  }

  /** Bandeja del usuario: invitaciones pendientes o ya respondidas. */
  async listInvitations(keycloakUserId: string): Promise<ProfessionalInvitation[]> {
    return this.deps.invitations.listByUser(keycloakUserId);
  }

  /** Aceptar da de alta al profesional; rechazar solo cierra la invitación. */
  async respondToInvitation(input: {
    keycloakUserId: string;
    invitationId: string;
    accept: boolean;
  }): Promise<{ tenantId: string; status: 'accepted' | 'rejected' }> {
    const invitation = await this.deps.invitations.findById(input.invitationId);
    if (!invitation || invitation.keycloakUserId !== input.keycloakUserId) {
      throw new NotFoundError('ProfessionalInvitation', input.invitationId);
    }
    if (invitation.status !== 'pending') {
      throw new ConflictError('INVITATION_ALREADY_ANSWERED', 'invitation was already answered');
    }
    if (input.accept) {
      await this.deps.identity.ensureRealmRole(input.keycloakUserId, 'ry_professional');
      await this.linkProfessional({
        tenantId: invitation.tenantId,
        keycloakUserId: input.keycloakUserId,
        name: invitation.name,
        title: invitation.title,
        serviceIds: invitation.serviceIds,
        weeklySchedule: invitation.weeklySchedule,
        actor: input.keycloakUserId,
      });
    }
    const status = input.accept ? 'accepted' : 'rejected';
    await this.deps.invitations.save({
      ...invitation,
      status,
      respondedAt: new Date().toISOString(),
    });
    return { tenantId: invitation.tenantId, status };
  }

  private async linkProfessional(input: {
    tenantId: string;
    keycloakUserId: string;
    name: string;
    title?: string;
    avatarUrl?: string;
    serviceIds: string[];
    weeklySchedule?: Record<string, Array<{ start: string; end: string }>>;
    phone?: string;
    actor: string;
  }): Promise<{ id: string; tenantId: string; name: string; keycloakUserId: string }> {
    await this.deps.identity.ensureRealmRole(input.keycloakUserId, 'ry_professional');
    const existing = await this.deps.professionals.findByKeycloakUserId(
      input.tenantId,
      input.keycloakUserId,
    );
    if (existing) {
      throw new ConflictError(
        'PROFESSIONAL_ALREADY_LINKED',
        `A professional linked to ${input.keycloakUserId} already exists in tenant ${input.tenantId}`,
      );
    }
    const professional: Professional = {
      id: uuid(),
      tenantId: input.tenantId,
      name: input.name,
      title: input.title,
      avatarUrl: input.avatarUrl,
      serviceIds: input.serviceIds,
      schedule: input.weeklySchedule
        ? normalizeWeeklySchedule(input.weeklySchedule)
        : defaultWeeklySchedule(),
      active: true,
      keycloakUserId: input.keycloakUserId,
      phone: input.phone,
      version: 1,
    };
    await this.deps.professionals.create(professional, input.actor);
    await this.deps.tenantUsers.createOrUpdate({
      tenantId: input.tenantId,
      keycloakUserId: input.keycloakUserId,
      role: 'professional',
      status: 'active',
      syncedAt: new Date().toISOString(),
    });
    return {
      id: professional.id,
      tenantId: professional.tenantId,
      name: professional.name,
      keycloakUserId: input.keycloakUserId,
    };
  }

  /** Directorio público de negocios activos para la home de la plataforma. */
  async publicDirectory(): Promise<
    Array<{
      slug: string;
      name: string;
      tagline: string;
      description: string;
      country: string;
      city: string;
      currency: 'COP' | 'USD';
      category: Tenant['category'];
      logoUrl?: string;
      coverUrl?: string;
      address?: string;
      servicesCount: number;
      professionalsCount: number;
    }>
  > {
    const tenants = await this.deps.tenants.list();
    const active = tenants.filter((t) => t.bookingStatus === 'active' && !t.deletedAt);
    const rows: ReturnType<OnboardingUseCases['publicDirectory']> extends Promise<infer R>
      ? R
      : never = [];
    for (const tenant of active) {
      const services = await this.deps.services.findByTenant(tenant.tenantId, true);
      const professionals = await this.deps.professionals.findByTenant(tenant.tenantId);
      rows.push({
        slug: tenant.slug,
        name: tenant.name,
        tagline: tenant.tagline,
        description: tenant.description,
        country: tenant.country ?? '',
        city: tenant.city ?? '',
        currency: tenant.currency,
        category: tenant.category ?? 'other',
        logoUrl: tenant.logoUrl,
        coverUrl: tenant.coverUrl,
        address: tenant.address,
        servicesCount: services.filter((s) => s.active).length,
        professionalsCount: professionals.filter((p) => p.active).length,
      });
    }
    return rows;
  }

  private async assertOwner(tenantId: string, keycloakUserId: string): Promise<void> {
    const memberships = await this.deps.tenantUsers.findByKeycloakAndTenant(tenantId, keycloakUserId);
    if (!memberships.some((m) => m.role === 'owner' && m.status === 'active')) {
      throw new ForbiddenError(`Owner membership required in tenant ${tenantId}`);
    }
  }

  private async assertNameAvailableForOwner(keycloakUserId: string, name: string): Promise<void> {
    const memberships = await this.deps.tenantUsers.findByIdentity(keycloakUserId);
    const ownerTenantIds = memberships
      .filter((m) => m.role === 'owner' && m.status === 'active')
      .map((m) => m.tenantId);
    if (!ownerTenantIds.length) return;
    const normalized = normalizeTenantName(name);
    const tenants = await this.deps.tenants.list();
    const duplicate = tenants.some(
      (t) =>
        ownerTenantIds.includes(t.tenantId) &&
        (t.status ?? 'active') === 'active' &&
        normalizeTenantName(t.name) === normalized,
    );
    if (duplicate) {
      throw new ConflictError(
        'TENANT_NAME_TAKEN',
        `Ya tienes un negocio activo llamado ${name.trim()}. Archívalo o elimínalo para crear uno con el mismo nombre.`,
        { field: 'name', name: name.trim() },
      );
    }
  }
}

export function tempPassword(): string {
  // Prefijo fijo: cumple los requisitos de clase de caracteres del IdP.
  return `Ry9!${randomBytes(12).toString('base64url')}`;
}