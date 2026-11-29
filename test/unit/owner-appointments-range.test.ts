import { describe, expect, it } from 'vitest';
import { DashboardUseCases } from '../../src/application/usecases/dashboard/dashboard.usecases';
import type { Appointment, Tenant } from '../../src/domain/entities';

const tenant = {
  tenantId: 't',
  timezone: 'America/Bogota',
  settings: { advancePaymentPercentage: 30 },
} as unknown as Tenant;

const appointment = {
  id: 'a',
  tenantId: 't',
  serviceSnapshot: { serviceId: 's', name: 'S', price: 100000, currency: 'COP', durationMinutes: 30 },
  startTime: '2026-10-11T02:00:00.000Z', // 10-oct 21:00 en Bogotá
  status: 'confirmed',
  paymentStatus: 'approved',
  paidAmount: 30000,
} as unknown as Appointment;

describe('ownerAppointments con rango por día', () => {
  it('incluye el día final completo en la zona del negocio', async () => {
    let seen: { from?: string; to?: string } = {};
    const repos = {
      tenants: { findById: async () => tenant },
      appointments: {
        listByTenant: async (_tenantId: string, from?: string, to?: string) => {
          seen = { from, to };
          return [appointment];
        },
      },
    };
    const usecases = new DashboardUseCases(repos as never);

    const result = await usecases.ownerAppointments({ tenantId: 't', from: '2026-10-10', to: '2026-10-10' });

    expect(result.rows).toHaveLength(1);
    expect(seen.from).toBe('2026-10-10T05:00:00.000Z');
    expect(seen.to).toBe('2026-10-11T05:00:00.000Z');
  });
});
