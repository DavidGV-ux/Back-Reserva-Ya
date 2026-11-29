import { Router } from 'express';
import { z } from 'zod';
import { AppServices } from '../../../application/container';
import { ValidationError } from '../../../shared/errors';
import { asyncRoute } from '../middleware/errors';
import { requireAuth } from '../middleware/auth';
import { KeycloakVerifier } from '../../../infrastructure/auth/keycloak';
import { TENANT_CATEGORIES } from '../../../domain/entities';

export const onboardingSchema = z.object({
  slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'kebab-case requerido'),
  name: z.string().min(1).max(100),
  category: z.enum(TENANT_CATEGORIES).optional(),
  tagline: z.string().max(200).optional(),
  description: z.string().max(1000).optional(),
  timezone: z.string().optional(),
  country: z.string().optional(),
  city: z.string().optional(),
  currency: z.enum(['COP', 'USD']).default('COP'),
  phone: z.string().regex(/^\+?[0-9\s()\-]*$/, 'teléfono inválido').optional(),
  address: z.string().optional(),
  legal: z
    .object({
      privacy: z.literal(true),
      terms: z.literal(true),
      version: z.string().min(1).default('2026-11-29'),
    }),
  logoUrl: z.string().optional(),
  coverUrl: z.string().optional(),
  settings: z
    .object({
      cancellationToleranceHours: z.number().int().min(0).max(720).optional(),
      upfrontPercent: z.number().int().min(0).max(100).optional(),
      slotGranularityMinutes: z.number().int().min(1).max(1440).optional(),
      bookingMode: z.enum(['exclusive', 'capacity']).optional(),
      capacityPerSlot: z.number().int().min(1).max(500).optional(),
      paymentTimeoutMinutes: z.number().int().min(1).max(1440).optional(),
      reminderHours: z.number().int().min(0).max(720).optional(),
      preferredNotificationChannel: z.enum(['whatsapp', 'email', 'sms']).optional(),
    })
    .optional(),
});

export function onboardingRouter(services: AppServices, verifier: KeycloakVerifier): Router {
  const router = Router();

  router.post(
    '/tenants',
    requireAuth(verifier),
    asyncRoute(async (req, res) => {
      const parsed = onboardingSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ValidationError('invalid onboarding payload', { issues: parsed.error.issues });
      }
      const body = parsed.data;
      const result = await services.onboarding.onboardTenant({
        actor: {
          keycloakUserId: req.principal!.sub,
          email: req.principal!.email,
          name: req.principal!.name,
          preferredUsername: req.principal!.preferredUsername,
        },
        slug: body.slug,
        name: body.name,
        category: body.category,
        tagline: body.tagline,
        description: body.description,
        timezone: body.timezone,
        country: body.country,
        city: body.city,
        currency: body.currency,
        phone: body.phone,
        address: body.address,
        legal: {
          acceptedAt: new Date().toISOString(),
          version: body.legal.version,
        },
        logoUrl: body.logoUrl,
        coverUrl: body.coverUrl,
        settings: body.settings
          ? {
              cancellationToleranceHours: body.settings?.cancellationToleranceHours,
              advancePaymentPercentage: body.settings?.upfrontPercent,
              slotGranularityMinutes: body.settings?.slotGranularityMinutes,
              bookingMode: body.settings?.bookingMode,
              capacityPerSlot: body.settings?.capacityPerSlot,
              paymentTimeoutMinutes: body.settings?.paymentTimeoutMinutes,
              reminderHours: body.settings?.reminderHours,
              preferredNotificationChannel: body.settings?.preferredNotificationChannel,
            }
          : undefined,
      });
      res.status(201).json({
        tenant: result.tenant,
        identity: { ownerRoleGranted: result.ownerRoleGranted },
        confirmation: {
          message: 'Tenant creado. Si el rol no aparece aún, vuelve a autenticarte.',
          nextStep: '/app/owner',
        },
      });
    }),
  );

  return router;
}

export { requireAuth };