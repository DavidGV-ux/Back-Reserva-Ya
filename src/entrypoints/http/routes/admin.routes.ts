import { Request, Router } from 'express';
import { AppServices } from '../../../application/container';
import { ValidationError } from '../../../shared/errors';
import { asyncRoute } from '../middleware/errors';
import { requireAuth, requirePlatformAdmin } from '../middleware/auth';
import { KeycloakVerifier } from '../../../infrastructure/auth/keycloak';
import { z } from 'zod';
import { TENANT_CATEGORIES } from '../../../domain/entities';
import { SETTLEMENT_REASON_LABELS, SettlementRow } from '../../../domain/rules/settlement-rules';
import { param } from './params';
import { adminRefundDecisionSchema } from './refund-schemas';

function dayQuery(req: Request, key: string): string | undefined {
  const value = req.query[key];
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : undefined;
}

function csvCell(value: string | number): string {
  return `"${String(value).replace(/"/g, '""')}"`;
}

function settlementCsv(rows: SettlementRow[]): string {
  const header = [
    'Negocio',
    'Identificador',
    'Moneda',
    'Citas completadas',
    'Transacciones aprobadas',
    'Ingresos',
    'Reembolsos',
    'Total a enviar',
    'Motivo de no concreción',
  ];
  const lines = rows.map((row) =>
    [
      row.name,
      row.slug,
      row.currency,
      row.completedAppointments,
      row.approvedTransactions,
      row.income,
      row.refunds,
      row.net,
      row.reasons.map((reason) => SETTLEMENT_REASON_LABELS[reason]).join('; '),
    ]
      .map(csvCell)
      .join(','),
  );
  return [header.map(csvCell).join(','), ...lines].join('\r\n');
}

export const createTenantSchema = z.object({
  slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'kebab-case required'),
  tenantId: z.string().min(3),
  name: z.string().min(1),
  category: z.enum(TENANT_CATEGORIES).optional(),
  currency: z.enum(['COP', 'USD']),
  planCode: z.string().min(1),
  timezone: z.string().optional(),
  country: z.string().optional(),
  city: z.string().optional(),
  address: z.string().optional(),
  phone: z.string().optional(),
  tagline: z.string().optional(),
  description: z.string().optional(),
  settings: z
    .object({
      cancellationToleranceHours: z.number().int().min(0).max(720).optional(),
      upfrontPercent: z.number().int().min(0).max(100).optional(),
      slotGranularityMinutes: z.number().int().min(1).max(1440).optional(),
      bookingMode: z.enum(['exclusive', 'capacity']).optional(),
      capacityPerSlot: z.number().int().min(1).max(500).optional(),
      paymentTimeoutMinutes: z.number().int().min(1).max(1440).optional(),
      reminderHours: z.number().int().min(1).max(72).optional(),
    })
    .optional(),
});

export function adminRouter(services: AppServices, verifier: KeycloakVerifier): Router {
  const router = Router();

  router.get(
    '/tenants',
    requireAuth(verifier),
    requirePlatformAdmin(services),
    asyncRoute(async (req, res) => {
      const rows = await services.tenants.listTenants({
        as: { keycloakUserId: req.principal!.sub, isPlatformAdmin: true },
      });
      const tenants = await Promise.all(
        rows.map(async (r) => {
          const settings = await services.tenants.getOwnerSettings(r.tenant.tenantId);
          return {
            tenantId: r.tenant.tenantId,
            slug: r.tenant.slug,
            name: r.tenant.name,
            country: r.country,
            plan: r.plan.name,
            commission: r.plan.commissionRate,
            status: r.status === 'active' ? 'active' : 'suspended',
            bankName: settings.settings.bankName ?? null,
            bankAccount: settings.settings.bankAccount ?? null,
            bankAccountLast4: settings.settings.bankAccountLast4 ?? null,
          };
        }),
      );
      res.json(tenants);
    }),
  );

  router.get(
    '/settlements',
    requireAuth(verifier),
    requirePlatformAdmin(services),
    asyncRoute(async (req, res) => {
      const from = dayQuery(req, 'from');
      const to = dayQuery(req, 'to');
      res.json(await services.dashboard.platformSettlements(from, to));
    }),
  );

  router.get(
    '/settlements.csv',
    requireAuth(verifier),
    requirePlatformAdmin(services),
    asyncRoute(async (req, res) => {
      const from = dayQuery(req, 'from');
      const to = dayQuery(req, 'to');
      const rows = await services.dashboard.platformSettlements(from, to);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="reserwaya-liquidaciones.csv"');
      res.send(`\uFEFF${settlementCsv(rows)}`);
    }),
  );

  router.get(
    '/tenants/:tenantId/transactions',
    requireAuth(verifier),
    requirePlatformAdmin(services),
    asyncRoute(async (req, res) => {
      const from = dayQuery(req, 'from');
      const to = dayQuery(req, 'to');
      res.json(
        await services.dashboard.adminTenantTransactions(param(req, 'tenantId'), from, to),
      );
    }),
  );

  router.post(
    '/tenants',
    requireAuth(verifier),
    requirePlatformAdmin(services),
    asyncRoute(async (req, res) => {
      const parsed = createTenantSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ValidationError('invalid tenant payload', { issues: parsed.error.issues });
      }
      const body = parsed.data;
      const tenant = await services.tenants.createTenant({
        as: { keycloakUserId: req.principal!.sub, isPlatformAdmin: true },
        slug: body.slug,
        tenantId: body.tenantId,
        name: body.name,
        currency: body.currency,
        planCode: body.planCode,
        timezone: body.timezone,
        country: body.country,
        city: body.city,
        category: body.category,
        address: body.address,
        phone: body.phone,
        tagline: body.tagline,
        description: body.description,
        settings: body.settings
          ? {
            cancellationToleranceHours: body.settings?.cancellationToleranceHours,
            advancePaymentPercentage: body.settings?.upfrontPercent,
            slotGranularityMinutes: body.settings?.slotGranularityMinutes,
            bookingMode: body.settings?.bookingMode,
            capacityPerSlot: body.settings?.capacityPerSlot,
            paymentTimeoutMinutes: body.settings?.paymentTimeoutMinutes,
            reminderHours: body.settings?.reminderHours,
          }
          : undefined,
      });
      res.status(201).json(tenant);
    }),
  );

  router.get(
    '/tenants/:tenantId/refund-cases',
    requireAuth(verifier),
    requirePlatformAdmin(services),
    asyncRoute(async (req, res) => {
      res.json(await services.refundCases.listForAdmin(param(req, 'tenantId')));
    }),
  );

  router.get(
    '/tenants/:tenantId/refund-cases/:caseId',
    requireAuth(verifier),
    requirePlatformAdmin(services),
    asyncRoute(async (req, res) => {
      res.json(
        await services.refundCases.getForAdmin(param(req, 'tenantId'), param(req, 'caseId')),
      );
    }),
  );

  router.post(
    '/tenants/:tenantId/refund-cases/:caseId/decision',
    requireAuth(verifier),
    requirePlatformAdmin(services),
    asyncRoute(async (req, res) => {
      const parsed = adminRefundDecisionSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ValidationError('invalid refund decision payload', { issues: parsed.error.issues });
      }
      res.json(
        await services.refundCases.decideAsAdmin({
          tenantId: param(req, 'tenantId'),
          caseId: param(req, 'caseId'),
          approve: parsed.data.approve,
          note: parsed.data.note,
          actor: req.principal!.sub,
        }),
      );
    }),
  );

  return router;
}

export { requireAuth };