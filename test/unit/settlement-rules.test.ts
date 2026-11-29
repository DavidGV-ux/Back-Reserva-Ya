import { describe, expect, it } from 'vitest';
import {
  buildSettlements,
  SETTLEMENT_REASON_LABELS,
} from '../../src/domain/rules/settlement-rules';
import { Appointment, LedgerEntry, Tenant } from '../../src/domain/entities';

const tenant = {
  tenantId: 't1',
  slug: 'negocio-uno',
  name: 'Negocio Uno',
  currency: 'COP',
} as Tenant;

function appointment(id: string, status: Appointment['status'], paymentStatus: Appointment['paymentStatus'] = 'approved'): Appointment {
  return { id, tenantId: 't1', status, paymentStatus } as Appointment;
}

function income(appointmentId: string, amount: number, status: LedgerEntry['status'] = 'posted'): LedgerEntry {
  return {
    id: `l-${appointmentId}`,
    tenantId: 't1',
    appointmentId,
    type: 'payment_approved',
    account: 'tenant_balance',
    direction: 'credit',
    amount,
    status,
    timestamp: '2026-01-01T00:00:00.000Z',
  } as LedgerEntry;
}

describe('buildSettlements', () => {
  it('cuenta solo citas completadas y pagos aprobados, incluidos parciales', () => {
    const rows = buildSettlements({
      tenants: [tenant],
      appointments: [
        appointment('a1', 'completed'),
        appointment('a2', 'completed'),
        appointment('a3', 'cancelled'),
        appointment('a5', 'confirmed', 'pending'),
      ],
      movements: [
        income('a1', 30),
        income('a2', 20),
        income('a3', 50),
        income('a5', 99),
        income('a1', 10, 'pending'),
      ],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].completedAppointments).toBe(2);
    expect(rows[0].approvedTransactions).toBe(2);
    expect(rows[0].income).toBe(50);
    expect(rows[0].reasons).toContain('cancelled');
    expect(rows[0].reasons).toContain('unlinked_payment');
  });

  it('cuenta el pago aprobado de una cita confirmada aunque no esté completada', () => {
    const rows = buildSettlements({
      tenants: [tenant],
      appointments: [appointment('a4', 'confirmed')],
      movements: [income('a4', 40)],
    });
    expect(rows[0].completedAppointments).toBe(0);
    expect(rows[0].approvedTransactions).toBe(1);
    expect(rows[0].income).toBe(40);
    expect(rows[0].reasons).toEqual([]);
  });

  it('describe cada motivo con texto legible', () => {
    expect(SETTLEMENT_REASON_LABELS.no_show).toBeTruthy();
    expect(SETTLEMENT_REASON_LABELS.pending_payment).toBeTruthy();
  });
});
