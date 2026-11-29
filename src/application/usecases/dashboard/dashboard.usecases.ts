import { ConflictError, NotFoundError, ValidationError } from '../../../shared/errors';
import { Appointment, AvailabilityBlock, LedgerEntry, Tenant, TenantRole } from '../../../domain/entities';
import { AppointmentStatus } from '../../../domain/entities/types';
import {
  AppointmentRepository,
  AvailabilityBlockRepository,
  LedgerRepository,
  PaymentTransactionRepository,
  TenantRepository,
  TenantUserRepository,
} from '../../../domain/ports/repositories';
import { addDaysUtc, todayUtcParts, utcLocalStartMs } from '../../../shared/timezone';
import { buildOwnerReport, dayRange, OwnerReport } from '../../../domain/rules/report-rules';
import { buildSettlements, SettlementRow } from '../../../domain/rules/settlement-rules';

const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
export const MAX_REPORT_DAYS = 366;

function parseDayKey(value: string, field: string): { year: number; month: number; day: number } {
  if (!DAY_KEY_RE.test(value)) throw new ValidationError(`${field} must be YYYY-MM-DD`);
  const [year, month, day] = value.split('-').map(Number) as [number, number, number];
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    throw new ValidationError(`${field} is not a valid date`);
  }
  return { year, month, day };
}

export interface OwnerOverview {
  tenant: Tenant;
  revenue: number;
  totalAppointments: number;
  confirmedToday: number;
  occupancy: number;
  commission: number;
  commissionRate: number;
  upcoming: Appointment[];
  movements: LedgerEntry[];
  owner: { keycloakUserId: string; role: TenantRole };
}

export interface ProfessionalAgenda {
  professionalId: string;
  appointments: Appointment[];
  blocks: AvailabilityBlock[];
}

export interface OwnerAppointmentRow {
  appointment: Appointment;
  advanceAmount: number;
  paidAmount: number;
  dueAmount: number;
  currency: string;
}

const TERMINAL_STATUSES: readonly AppointmentStatus[] = ['cancelled', 'expired', 'completed', 'no_show'];
const STATUS_FOR_OWNER: readonly AppointmentStatus[] = ['completed', 'no_show'];

export class DashboardUseCases {
  constructor(
    private readonly repos: {
      tenants: TenantRepository;
      appointments: AppointmentRepository;
      ledger: LedgerRepository;
      tenantUsers: TenantUserRepository;
      availabilityBlocks: AvailabilityBlockRepository;
      paymentTransactions: PaymentTransactionRepository;
    },
  ) {}

  private dayRange(from?: string, to?: string): { from: string; to: string } {
    if (!from || !to) {
      return { from: '1970-01-01T00:00:00.000Z', to: '2100-01-01T00:00:00.000Z' };
    }
    if (from > to) throw new ValidationError('from must be before or equal to to');
    const start = parseDayKey(from, 'from');
    const end = parseDayKey(to, 'to');
    return {
      from: new Date(Date.UTC(start.year, start.month - 1, start.day)).toISOString(),
      to: new Date(Date.UTC(end.year, end.month - 1, end.day + 1)).toISOString(),
    };
  }

  /** Reporte global de liquidaciones: una fila por negocio con motivos de exclusión. */
  async platformSettlements(from?: string, to?: string): Promise<SettlementRow[]> {
    const tenants = await this.repos.tenants.list(true);
    const range = this.dayRange(from, to);
    const fromIso = from && to ? range.from : undefined;
    const toIso = from && to ? range.to : undefined;
    const data = await Promise.all(
      tenants.map(async (tenant) => ({
        tenant,
        appointments: await this.repos.appointments.listByTenant(tenant.tenantId, fromIso, toIso),
        movements: await this.repos.ledger.findByTenantRange(tenant.tenantId, range.from, range.to),
      })),
    );
    return buildSettlements({
      tenants: data.map((d) => d.tenant),
      appointments: data.flatMap((d) => d.appointments),
      movements: data.flatMap((d) => d.movements),
    });
  }

  /** Movimientos contables de un negocio, con el mismo rango de días del panel admin. */
  async adminTenantTransactions(
    tenantId: string,
    from?: string,
    to?: string,
  ): Promise<{ tenant: Tenant; rows: LedgerEntry[] }> {
    const tenant = await this.repos.tenants.findById(tenantId);
    if (!tenant) throw new NotFoundError('Tenant', tenantId);
    const range = this.dayRange(from, to);
    return {
      tenant,
      rows: await this.repos.ledger.findByTenantRange(tenantId, range.from, range.to),
    };
  }

  /**
   * Monto realmente pagado por el cliente. En citas creadas antes de que se
   * persistiera `paidAmount`, se recupera el monto bruto de la transacción
   * aprobada (enlace de pago por anticipo o por el total).
   */
  async #resolvePaidAmount(appointment: Appointment, advanceAmount: number): Promise<number> {
    if (appointment.paymentStatus !== 'approved' || appointment.status === 'cancelled') return 0;
    if (appointment.paidAmount && appointment.paidAmount > 0) return appointment.paidAmount;
    if (appointment.latestPaymentTransactionId) {
      try {
        const tx = await this.repos.paymentTransactions.findById(
          appointment.tenantId,
          appointment.latestPaymentTransactionId,
        );
        if (tx && tx.status === 'approved' && tx.operation === 'charge' && tx.amount > 0) {
          return Math.round(tx.amount * 100) / 100;
        }
      } catch {
        // si no existe la transacción, se cae al anticipo
      }
    }
    return advanceAmount;
  }

  async ownerOverview(
    tenantId: string,
    requestorKeycloakId: string,
    from?: string,
    to?: string,
  ): Promise<OwnerOverview> {
    const tenant = await this.repos.tenants.findById(tenantId);
    if (!tenant) throw new NotFoundError('Tenant', tenantId);

    const now = new Date();
    const today = todayUtcParts(tenant.timezone);
    const todayMs = utcLocalStartMs(tenant.timezone, today.year, today.month, today.day);
    const todayEndMs = todayMs + 86_400_000;
    const windowEnd = addDaysUtc(tenant.timezone, today, 30).ms;

    let movements: LedgerEntry[];
    if (from && to) {
      const start = parseDayKey(from, 'from');
      const end = parseDayKey(to, 'to');
      if (from > to) throw new ValidationError('from must be before or equal to to');
      const startIso = new Date(utcLocalStartMs(tenant.timezone, start.year, start.month, start.day)).toISOString();
      const endIso = new Date(addDaysUtc(tenant.timezone, end, 1).ms).toISOString();
      movements = await this.repos.ledger.findByTenantRange(tenantId, startIso, endIso);
    } else {
      movements = await this.repos.ledger.findByTenant(tenantId, 50);
    }

    const [upcoming, todayAppointments, allCount] = await Promise.all([
      this.repos.appointments.findUpcomingByTenant(tenantId, now.toISOString(), new Date(windowEnd).toISOString()),
      this.repos.appointments.findUpcomingByTenant(
        tenantId,
        new Date(todayMs).toISOString(),
        new Date(todayEndMs).toISOString(),
      ),
      this.repos.appointments.countByTenant(tenantId, new Date(now.getTime() - 90 * 86_400_000).toISOString()),
    ]);

    const ownerUser = (await this.repos.tenantUsers.findByKeycloakAndTenant(tenantId, requestorKeycloakId)).find(
      (u) => u.role === 'owner',
    );
    const owner = ownerUser ?? { keycloakUserId: requestorKeycloakId, role: 'owner' as TenantRole };

    const revenue = movements.filter((m) => m.account === 'tenant_balance' && m.direction === 'credit')
      .reduce((s, m) => s + m.amount, 0);
    const commission = movements.filter((m) => m.account === 'platform_revenue' && m.direction === 'credit')
      .reduce((s, m) => s + m.amount, 0);

    const confirmedToday = todayAppointments.filter((a) => a.status === 'confirmed').length;
    const busyMinutes = todayAppointments.reduce((s, a) => s + a.serviceSnapshot.durationMinutes, 0);
    const occupancy = Math.min(100, Math.round((busyMinutes / (3 * 8 * 60)) * 100));

    return {
      tenant,
      revenue: Math.round(revenue * 100) / 100,
      totalAppointments: allCount,
      confirmedToday,
      occupancy,
      commission: Math.round(commission * 100) / 100,
      commissionRate: tenant.planId === 'plan_basico' ? 0.05 : 0.03,
      upcoming: upcoming
        .filter((a) => a.status === 'confirmed')
        .sort((a, b) => a.startTime.localeCompare(b.startTime))
        .slice(0, 20),
      movements,
      owner,
    };
  }

  /**
   * Reporte de ingresos, comisión y reembolsos del owner entre dos días locales
   * del negocio (`from` y `to` en YYYY-MM-DD, ambos inclusive).
   */
  async ownerReport(input: { tenantId: string; from: string; to: string }): Promise<OwnerReport> {
    const fromParts = parseDayKey(input.from, 'from');
    const toParts = parseDayKey(input.to, 'to');
    if (input.from > input.to) throw new ValidationError('from must be before or equal to to');
    if (dayRange(input.from, input.to).length > MAX_REPORT_DAYS) {
      throw new ValidationError(`range cannot exceed ${MAX_REPORT_DAYS} days`);
    }

    const tenant = await this.repos.tenants.findById(input.tenantId);
    if (!tenant) throw new NotFoundError('Tenant', input.tenantId);

    const startIso = new Date(
      utcLocalStartMs(tenant.timezone, fromParts.year, fromParts.month, fromParts.day),
    ).toISOString();
    const endIso = new Date(addDaysUtc(tenant.timezone, toParts, 1).ms).toISOString();

    const [movements, appointments] = await Promise.all([
      this.repos.ledger.findByTenantRange(input.tenantId, startIso, endIso),
      this.repos.appointments.listByTenant(input.tenantId, startIso, endIso),
    ]);

    return buildOwnerReport({
      from: input.from,
      to: input.to,
      timeZone: tenant.timezone,
      currency: tenant.currency,
      movements,
      appointments,
    });
  }

  async professionalAgenda(input: {
    tenantId: string;
    professionalId: string;
    from: string;
    to: string;
  }): Promise<ProfessionalAgenda> {
    const { tenantId, professionalId, from, to } = input;
    const fromDate = new Date(from);
    const toDate = new Date(to);
    if (!Number.isFinite(fromDate.getTime()) || !Number.isFinite(toDate.getTime())) {
      throw new ValidationError('from/to must be ISO dates');
    }
    const [appointments, blocks] = await Promise.all([
      this.repos.appointments.findByProfessional(tenantId, professionalId, from, to),
      this.repos.availabilityBlocks.findActiveByProfessional(tenantId, professionalId, from, to),
    ]);
    return {
      professionalId,
      appointments: appointments.sort((a, b) => a.startTime.localeCompare(b.startTime)),
      blocks: blocks.sort((a, b) => a.startTime.localeCompare(b.startTime)),
    };
  }

  async ownerAppointments(input: {
    tenantId: string;
    from?: string;
    to?: string;
  }): Promise<{ tenant: Tenant; rows: OwnerAppointmentRow[] }> {
    const tenant = await this.repos.tenants.findById(input.tenantId);
    if (!tenant) throw new NotFoundError('Tenant', input.tenantId);

    const startDay = input.from && DAY_KEY_RE.test(input.from) ? parseDayKey(input.from, 'from') : undefined;
    const endDay = input.to && DAY_KEY_RE.test(input.to) ? parseDayKey(input.to, 'to') : undefined;
    const from = startDay
      ? new Date(utcLocalStartMs(tenant.timezone, startDay.year, startDay.month, startDay.day)).toISOString()
      : input.from ?? new Date(Date.now() - 30 * 86_400_000).toISOString();
    // $lt es exclusivo: el día elegido debe incluirse completo en la zona del negocio.
    const to = endDay
      ? new Date(addDaysUtc(tenant.timezone, endDay, 1).ms).toISOString()
      : input.to ?? new Date(Date.now() + 60 * 86_400_000).toISOString();
    const appointments = await this.repos.appointments.listByTenant(input.tenantId, from, to);

    const advancePct = tenant.settings.advancePaymentPercentage;
    const rows: OwnerAppointmentRow[] = [];
    for (const appointment of appointments) {
      const advanceAmount =
        Math.round((appointment.serviceSnapshot.price * advancePct) / 100 * 100) / 100;
      const paidAmount = await this.#resolvePaidAmount(appointment, advanceAmount);
      rows.push({
        appointment,
        advanceAmount,
        paidAmount,
        dueAmount: Math.round((appointment.serviceSnapshot.price - paidAmount) * 100) / 100,
        currency: appointment.serviceSnapshot.currency,
      });
    }

    return { tenant, rows };
  }

  async ownerSetStatus(input: {
    tenantId: string;
    appointmentId: string;
    status: AppointmentStatus;
    version: number;
    actor: string;
  }): Promise<OwnerAppointmentRow> {
    if (!STATUS_FOR_OWNER.includes(input.status)) {
      throw new ValidationError(`owner can only set status to ${STATUS_FOR_OWNER.join(', ')}`);
    }
    const appointment = await this.repos.appointments.findById(input.tenantId, input.appointmentId);
    if (!appointment) throw new NotFoundError('Appointment', input.appointmentId);
    if (TERMINAL_STATUSES.includes(appointment.status)) {
      throw new ConflictError('APPOINTMENT_TERMINAL', `appointment is already ${appointment.status}`);
    }
    const tenant = await this.repos.tenants.findById(input.tenantId);
    if (!tenant) throw new NotFoundError('Tenant', input.tenantId);

    const updated = await this.repos.appointments.updateStatus(
      input.tenantId,
      input.appointmentId,
      input.version,
      { status: input.status },
      input.actor,
    );

    const advancePct = tenant.settings.advancePaymentPercentage;
    const advanceAmount = Math.round((updated.serviceSnapshot.price * advancePct) / 100 * 100) / 100;
    const paidAmount = await this.#resolvePaidAmount(updated, advanceAmount);
    return {
      appointment: updated,
      advanceAmount,
      paidAmount,
      dueAmount: Math.round((updated.serviceSnapshot.price - paidAmount) * 100) / 100,
      currency: updated.serviceSnapshot.currency,
    };
  }
}