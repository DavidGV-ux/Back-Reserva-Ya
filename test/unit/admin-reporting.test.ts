import { describe, expect, it } from 'vitest';
import { DashboardUseCases } from '../../src/application/usecases/dashboard/dashboard.usecases';
import type { LedgerEntry, Tenant } from '../../src/domain/entities';

function tenant(id: string, name: string): Tenant {
  return {
    id: `id_${id}`,
    tenantId: id,
    slug: id,
    planId: 'plan_basico',
    name,
    tagline: '',
    description: '',
    timezone: 'UTC',
    currency: 'COP',
    settings: {
      defaultLanguage: 'es',
      activeLanguages: ['es'],
      slotGranularityMinutes: 30,
      cancellationToleranceHours: 24,
      paymentTimeoutMinutes: 15,
      advancePaymentPercentage: 30,
      preferredNotificationChannel: 'email',
      reminderHours: 24,
    },
    bookingStatus: 'active',
    version: 1,
  };
}

function movement(tenantId: string, timestamp: string): LedgerEntry {
  return {
    id: `m_${tenantId}_${timestamp}`,
    tenantId,
    transactionId: 'tx_1',
    appointmentId: 'a_1',
    type: 'payment_approved',
    account: 'tenant_balance',
    direction: 'credit',
    amount: 1000,
    currency: 'COP',
    status: 'posted',
    timestamp,
  };
}

function buildUseCases(movements: LedgerEntry[]) {
  const tenants = [tenant('t_a', 'Cafe Cloud'), tenant('t_b', 'Barberia')];
  return new DashboardUseCases({
    tenants: {
      list: async () => tenants,
      findById: async (id: string) => tenants.find((t) => t.tenantId === id) ?? null,
    },
    appointments: {
      listByTenant: async (tenantId: string) =>
        tenantId === 't_a'
          ? [{ id: 'a_1', tenantId, status: 'completed', paymentStatus: 'approved' } as never]
          : [],
    },
    ledger: {
      findByTenantRange: async (tenantId: string, from: string, to: string) =>
        movements.filter(
          (m) => m.tenantId === tenantId && m.timestamp >= from && m.timestamp < to,
        ),
    },
  } as never);
}

describe('reportes de plataforma con rango de fechas', () => {
  const movements = [
    movement('t_a', '2026-11-05T12:00:00.000Z'),
    movement('t_a', '2026-12-05T12:00:00.000Z'),
    movement('t_b', '2026-11-06T12:00:00.000Z'),
  ];

  it('filtra liquidaciones por rango de días', async () => {
    const rows = await buildUseCases(movements).platformSettlements('2026-11-01', '2026-11-30');

    expect(rows).toHaveLength(2);
    expect(rows[0].income).toBe(1000);
    expect(rows[1].income).toBe(0);
  });

  it('devuelve las transacciones del negocio dentro del rango solicitado', async () => {
    const result = await buildUseCases(movements).adminTenantTransactions(
      't_a',
      '2026-11-01',
      '2026-11-30',
    );

    expect(result.tenant.name).toBe('Cafe Cloud');
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].timestamp).toBe('2026-11-05T12:00:00.000Z');
  });
});
