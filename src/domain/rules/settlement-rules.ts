import { Appointment, LedgerEntry, Tenant } from '../entities';
import { isIncomeEntry, isRefundEntry } from './report-rules';
import { money } from '../../shared/money';

export type SettlementReason =
  | 'cancelled'
  | 'no_show'
  | 'expired'
  | 'pending_payment'
  | 'payment_failed'
  | 'pending_completion'
  | 'needs_reassignment'
  | 'unlinked_payment';

export interface SettlementRow {
  tenantId: string;
  slug: string;
  name: string;
  currency: string;
  completedAppointments: number;
  approvedTransactions: number;
  income: number;
  refunds: number;
  net: number;
  reasons: SettlementReason[];
}

const REASON_BY_STATUS: Partial<Record<Appointment['status'], SettlementReason>> = {
  cancelled: 'cancelled',
  no_show: 'no_show',
  expired: 'expired',
  pending_payment: 'pending_payment',
  needs_reassignment: 'needs_reassignment',
  confirmed: 'pending_completion',
};

function reasonForAppointment(appointment: Appointment): SettlementReason {
  if (appointment.paymentStatus === 'rejected' || appointment.paymentStatus === 'refunded') {
    return 'payment_failed';
  }
  return REASON_BY_STATUS[appointment.status] ?? 'pending_completion';
}

/** Totales a liquidar por negocio. Cuentan pagos aprobados de citas completadas o confirmadas, con asiento contabilizado. */
export function buildSettlements(input: {
  tenants: Tenant[];
  appointments: Appointment[];
  movements: LedgerEntry[];
}): SettlementRow[] {
  const appointmentsByTenant = new Map<string, Appointment[]>();
  for (const appointment of input.appointments) {
    const list = appointmentsByTenant.get(appointment.tenantId) ?? [];
    list.push(appointment);
    appointmentsByTenant.set(appointment.tenantId, list);
  }

  const movementsByTenant = new Map<string, LedgerEntry[]>();
  for (const movement of input.movements) {
    const list = movementsByTenant.get(movement.tenantId) ?? [];
    list.push(movement);
    movementsByTenant.set(movement.tenantId, list);
  }

  return input.tenants
    .filter((tenant) => !tenant.deletedAt)
    .map((tenant) => {
      const appointments = appointmentsByTenant.get(tenant.tenantId) ?? [];
      const movements = movementsByTenant.get(tenant.tenantId) ?? [];
      const reasons = new Set<SettlementReason>();
      const completedIds = new Set(
        appointments.filter((a) => a.status === 'completed').map((a) => a.id),
      );
      const payableIds = new Set(
        appointments
          .filter(
            (a) =>
              a.status === 'completed' ||
              (a.status === 'confirmed' && a.paymentStatus === 'approved'),
          )
          .map((a) => a.id),
      );

      const posted = movements.filter((m) => m.status === 'posted');
      const incomeEntries = posted.filter(
        (m) => isIncomeEntry(m) && payableIds.has(m.appointmentId ?? ''),
      );
      const paidIds = new Set(incomeEntries.map((m) => m.appointmentId ?? ''));
      for (const appointment of appointments) {
        if (!paidIds.has(appointment.id)) reasons.add(reasonForAppointment(appointment));
      }
      for (const movement of posted.filter(isIncomeEntry)) {
        if (!payableIds.has(movement.appointmentId ?? '')) reasons.add('unlinked_payment');
      }
      const refunds = money(
        posted.filter(isRefundEntry).reduce((sum, entry) => sum + entry.amount, 0),
      );
      const income = money(incomeEntries.reduce((sum, entry) => sum + entry.amount, 0));

      return {
        tenantId: tenant.tenantId,
        slug: tenant.slug,
        name: tenant.name,
        currency: tenant.currency,
        completedAppointments: completedIds.size,
        approvedTransactions: incomeEntries.length,
        income,
        refunds,
        net: money(income - refunds),
        reasons: [...reasons],
      };
    });
}

export const SETTLEMENT_REASON_LABELS: Record<SettlementReason, string> = {
  cancelled: 'Cita cancelada',
  no_show: 'Cliente no asistió',
  expired: 'Reserva expirada',
  pending_payment: 'Pago pendiente',
  payment_failed: 'Pago rechazado o reembolsado',
  pending_completion: 'Cita confirmada, aún no completada',
  needs_reassignment: 'Requiere reasignación',
  unlinked_payment: 'Pago aprobado sin cita completada',
};
