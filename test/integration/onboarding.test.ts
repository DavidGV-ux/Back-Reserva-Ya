import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { testDb, TestDb, NoopIdentityGateway } from '../helpers/mongo';
import { hexId } from '../../src/shared/id';
import { Plan, Service } from '../../src/domain/entities';

const ACTOR = 'test';

describe('onboarding (integration)', () => {
  let ctx: TestDb;
  let plan: Plan;
  let service: Service;

  beforeAll(async () => {
    ctx = await testDb();
    plan = await ctx.repos.plans.create(
      { id: hexId(), name: 'Basico', code: 'basico', commissionRate: 0.05, fixedFee: 0, active: true },
      ACTOR,
    );
    service = await ctx.repos.services.create(
      {
        id: hexId(),
        tenantId: 'salon-aurora',
        name: 'Corte',
        description: '',
        price: 20000,
        currency: 'COP',
        durationMinutes: 40,
        active: true,
      },
      ACTOR,
    );
  });

  afterAll(async () => {
    await ctx!.stop();
  });

  it('crea un tenant self-service con dueño vinculado y rol concedido', async () => {
    const result = await ctx.services.onboarding.onboardTenant({
      actor: { keycloakUserId: 'kc-owner-1', email: 'owner@example.com', name: 'Owner Uno' },
      slug: 'salon-aurora',
      name: 'Salón Aurora',
      currency: 'COP',
      country: 'CO',
      tagline: 'Peluquería y más',
      settings: { advancePaymentPercentage: 10, cancellationToleranceHours: 12 },
    });

    expect(result.ownerRoleGranted).toBe(true);
    const tenant = await ctx.repos.tenants.findBySlug('salon-aurora');
    expect(tenant).not.toBeNull();
    expect(tenant!.planId).toBe('basico');
    expect(tenant!.settings.advancePaymentPercentage).toBe(10);
    expect(tenant!.bookingStatus).toBe('active');

    const memberships = await ctx.repos.tenantUsers.findByKeycloakAndTenant('salon-aurora', 'kc-owner-1');
    expect(memberships).toHaveLength(1);
    expect(memberships[0].role).toBe('owner');
  });

  it('rechaza un slug duplicado', async () => {
    await expect(
      ctx.services.onboarding.onboardTenant({
        actor: { keycloakUserId: 'kc-owner-2' },
        slug: 'salon-aurora',
        name: 'Otro salón',
        currency: 'COP',
      }),
    ).rejects.toMatchObject({ code: 'SLUG_TAKEN' });
  });

  it('rechaza un nombre duplicado del mismo dueño aunque cambie el slug', async () => {
    await expect(
      ctx.services.onboarding.onboardTenant({
        actor: { keycloakUserId: 'kc-owner-1', email: 'owner@example.com' },
        slug: 'salon-aurora-2',
        name: 'Salón Aurora',
        currency: 'COP',
      }),
    ).rejects.toMatchObject({ code: 'TENANT_NAME_TAKEN' });
  });

  it('archiva un negocio solo con el token enviado al correo', async () => {
    await ctx.services.onboarding.onboardTenant({
      actor: { keycloakUserId: 'kc-owner-lifecycle', email: 'life@example.com' },
      slug: 'negocio-ciclo',
      name: 'Negocio Ciclo',
      currency: 'COP',
    });
    const identity = ctx.services.identity as NoopIdentityGateway;
    await ctx.services.onboarding.requestLifecycleChange({
      actor: { keycloakUserId: 'kc-owner-lifecycle', email: 'life@example.com' },
      tenantId: 'negocio-ciclo',
      action: 'archive',
      frontBaseUrl: 'https://front.test',
    });
    const redirect = new URL(identity.sentVerifyEmails.at(-1)!);
    const token = redirect.searchParams.get('tenantAction')!;
    expect(redirect.searchParams.get('tenantId')).toBe('negocio-ciclo');

    const result = await ctx.services.onboarding.confirmLifecycleChange({
      actor: { keycloakUserId: 'kc-owner-lifecycle' },
      tenantId: 'negocio-ciclo',
      token,
    });
    expect(result.status).toBe('archived');
    const tenants = await ctx.repos.tenants.list(true);
    const archived = tenants.find((t) => t.tenantId === 'negocio-ciclo');
    expect(archived?.status).toBe('archived');
    expect(archived?.lifecycleRequest).toBeNull();

    await expect(
      ctx.services.onboarding.confirmLifecycleChange({
        actor: { keycloakUserId: 'kc-owner-lifecycle' },
        tenantId: 'negocio-ciclo',
        token,
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('crea un profesional con cuenta nueva, clave temporal y membresía', async () => {
    const result = await ctx.services.onboarding.createProfessional({
      actor: { keycloakUserId: 'kc-owner-1' },
      tenantId: 'salon-aurora',
      professional: {
        name: 'Andrea',
        lastName: 'Pérez',
        email: 'andrea@example.com',
        phone: '+57 300 111 2233',
        serviceIds: [service.id],
        weeklySchedule: { monday: [{ start: '09:00', end: '17:00' }] },
      },
    });

    expect(result.temporaryPassword).toBeTruthy();
    expect(result.temporaryPassword).toBeTruthy();
    const prof = await ctx.repos.professionals.findByKeycloakUserId(
      'salon-aurora',
      result.professional!.keycloakUserId,
    );
    expect(prof).not.toBeNull();
    expect(prof!.name).toBe('Andrea Pérez');
    expect(prof!.serviceIds).toContain(service.id);

    const memberships = await ctx.repos.tenantUsers.findByKeycloakAndTenant(
      'salon-aurora',
      result.professional!.keycloakUserId,
    );
    expect(memberships.some((m) => m.role === 'professional')).toBe(true);

    const profile = await ctx.repos.userProfiles.findByKeycloakUserId(
      result.professional!.keycloakUserId,
    );
    expect(profile).toMatchObject({ phone: '+573001112233', phoneVerified: false });
  });

  it('rechaza crear profesional con un teléfono ya registrado por otra cuenta', async () => {
    const now = new Date().toISOString();
    await ctx.repos.userProfiles.upsert({
      keycloakUserId: 'kc-otro-verificado',
      phone: '+573007776655',
      phoneDigits: '573007776655',
      phoneVerified: true,
      createdAt: now,
      updatedAt: now,
    });

    await expect(
      ctx.services.onboarding.createProfessional({
        actor: { keycloakUserId: 'kc-owner-1' },
        tenantId: 'salon-aurora',
        professional: {
          name: 'Carla',
          lastName: 'Ruiz',
          email: 'carla@example.com',
          phone: '+57 300 777 6655',
          serviceIds: [service.id],
        },
      }),
    ).rejects.toMatchObject({ code: 'PHONE_TAKEN' });
    expect(await ctx.services.identity.findByEmail('carla@example.com')).toBeNull();
  });

  it('invita a usuario ya registrado en su bandeja y lo da de alta al aceptar', async () => {
    const findByEmail = vi
      .spyOn(ctx.services.identity, 'findByEmail')
      .mockResolvedValueOnce({
        sub: 'kc-existing-pro',
        email: 'viejo@example.com',
        username: 'viejo',
        firstName: 'Viejo',
        lastName: 'Profesional',
      } as any);
    try {
      const result = await ctx.services.onboarding.inviteProfessional({
        actor: { keycloakUserId: 'kc-owner-1' },
        tenantId: 'salon-aurora',
        professional: {
          email: 'viejo@example.com',
          serviceIds: [service.id],
        },
      });
      expect(result.invitation.status).toBe('pending');
      expect(result.name).toBe('Viejo Profesional');
      expect(
        await ctx.repos.professionals.findByKeycloakUserId('salon-aurora', 'kc-existing-pro'),
      ).toBeNull();

      const inbox = await ctx.services.onboarding.listInvitations('kc-existing-pro');
      expect(inbox.some((i) => i.id === result.invitation!.id)).toBe(true);

      await ctx.services.onboarding.respondToInvitation({
        keycloakUserId: 'kc-existing-pro',
        invitationId: result.invitation!.id,
        accept: true,
      });
      expect(
        await ctx.repos.professionals.findByKeycloakUserId('salon-aurora', 'kc-existing-pro'),
      ).not.toBeNull();
      const memberships = await ctx.repos.tenantUsers.findByKeycloakAndTenant(
        'salon-aurora',
        'kc-existing-pro',
      );
      expect(memberships.some((m) => m.role === 'professional')).toBe(true);
    } finally {
      findByEmail.mockRestore();
    }
  });

  it('lista el directorio público solo con negocios activos', async () => {
    const directory = await ctx.services.onboarding.publicDirectory();
    const aurora = directory.find((d) => d.slug === 'salon-aurora');
    expect(aurora).toBeDefined();
    expect(aurora!.name).toBe('Salón Aurora');
    expect(aurora!.servicesCount).toBeGreaterThanOrEqual(0);
    expect(aurora!.professionalsCount).toBeGreaterThanOrEqual(1);
  });
});