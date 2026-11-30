import { NotFoundError } from '../../../shared/errors';
import { Appointment, PaymentTransaction } from '../../../domain/entities';
import { PaymentGatewayProvider } from '../../../domain/ports/gateways';
import {
  AppointmentRepository,
  AvailabilityBlockRepository,
  PaymentTransactionRepository,
  TenantRepository,
  TimeSlotRepository,
} from '../../../domain/ports/repositories';
import { TransactionRepositories, UnitOfWork } from '../../../domain/ports/unit-of-work';
import {
  buildLedgerForApprovedCharge,
  buildLedgerForRejectedPayment,
  buildLedgerForRefund,
} from '../../../domain/rules/payments-rules';
import { HOLD_TTL_MS } from '../../../domain/rules/payment-hold';
import { hexId } from '../../../shared/id';
import { NotificationsUseCases } from '../notifications/notifications.usecases';

export interface PaymentEventResult {
  handled: boolean;
  reason?: 'duplicate' | 'unknown_reference' | 'pending' | 'invalid_reference';
  transaction?: PaymentTransaction;
  appointment?: Appointment;
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_REFERENCE = /^[A-Za-z0-9_-]{1,128}$/;

function safeText(value: unknown, pattern: RegExp): string | undefined {
  return typeof value === 'string' && pattern.test(value) ? value : undefined;
}

export interface ExpiryResult {
  scanned: number;
  expired: number;
  refundRequested: number;
  reconciled: number;
  skipped: number;
  failed: number;
}

export class PaymentsUseCases {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly gateway: PaymentGatewayProvider,
    private readonly repos: {
      appointments: AppointmentRepository;
      tenants: TenantRepository;
      paymentTransactions: PaymentTransactionRepository;
      availabilityBlocks: AvailabilityBlockRepository;
      timeSlots: TimeSlotRepository;
    },
    private readonly notifications?: NotificationsUseCases,
  ) {}

  get provider(): string {
    return this.gateway.name;
  }

  async processWebhook(input: { rawEvent: unknown; tenantId?: string }): Promise<PaymentEventResult> {
    const event = await this.gateway.confirmEvent(input.rawEvent);
    const requestedTenantId =
      safeText(event.metadata?.tenantId, SAFE_ID) ?? safeText(input.tenantId, SAFE_ID);
    const internalReference = safeText(event.internalReference, SAFE_REFERENCE);
    if (!internalReference) {
      return { handled: false, reason: 'invalid_reference' as const };
    }

    const result = await this.uow.withTransaction(async (tx) => {
      const alreadyProcessed = await tx.paymentTransactions.findByProviderEvent(
        event.provider,
        event.providerEventId,
      );
      if (alreadyProcessed) return { handled: false, reason: 'duplicate' as const, transaction: alreadyProcessed };

      const existing = await tx.paymentTransactions.findByInternalReference(
        requestedTenantId,
        internalReference,
      );
      if (!existing) return { handled: false, reason: 'unknown_reference' as const };

      const tenantId = existing.tenantId;
      const appointment = await tx.appointments.findById(tenantId, existing.appointmentId);
      if (!appointment) throw new NotFoundError('Appointment', existing.appointmentId);

      if (existing.status === 'approved') {
        return { handled: false, reason: 'duplicate' as const, transaction: existing, appointment };
      }

      if (event.status === 'pending') {
        return { handled: false, reason: 'pending' as const, transaction: existing, appointment };
      }

      if (event.operation === 'charge') {
        return this.applyChargeEvent(
          tx,
          existing,
          appointment,
          {
            providerTransactionId: event.providerTransactionId,
            providerEventId: event.providerEventId,
            status: event.status,
          },
          'payment-gateway',
        );
      }

      if (event.operation === 'refund') {
        const approved = await tx.paymentTransactions.updateStatus(
          tenantId,
          existing.id,
          existing.version,
          'approved',
          {
            providerTransactionId: event.providerTransactionId,
            providerEventId: event.providerEventId,
            actor: 'payment-gateway',
          },
        );
        const updated = await tx.appointments.updateStatus(
          tenantId,
          appointment.id,
          appointment.version,
          {
            status: appointment.status,
            paymentStatus: 'refunded',
            paidAmount: 0,
            cancellation: appointment.cancellation
              ? { ...appointment.cancellation, refundStatus: 'approved' as const }
              : appointment.cancellation,
          },
          'payment-gateway',
        );
        const entries = buildLedgerForRefund({ transaction: approved, appointment: updated });
        for (const entry of entries) {
          await tx.ledger.create(entry);
        }
        return { handled: true, transaction: approved, appointment: updated };
      }

      return { handled: false, reason: 'unknown_reference' as const };
    });

    // B-02: Emitir notificación de confirmación + recibo de pago cuando el cargo ha sido aprobado
    if (
      result.handled &&
      result.appointment?.status === 'confirmed' &&
      result.transaction?.operation === 'charge' &&
      result.transaction?.status === 'approved' &&
      this.notifications
    ) {
      const tenant = await this.repos.tenants
        .findById(result.appointment.tenantId)
        .catch(() => null);
      await this.notifications
        .notifyAppointmentEvent({
          appointment: result.appointment,
          tenant: tenant ?? undefined,
          type: 'confirmation',
          paidAmount: result.transaction.amount,
        })
        .catch(() => undefined);
    }

    return result;
  }

  private async applyChargeEvent(
    tx: TransactionRepositories,
    existing: PaymentTransaction,
    appointment: Appointment,
    intent: {
      providerTransactionId?: string;
      providerEventId: string;
      status: PaymentTransaction['status'];
    },
    actor: string,
  ): Promise<PaymentEventResult> {
    const { tenantId } = existing;
    if (intent.status === 'approved') {
      const approved = await tx.paymentTransactions.updateStatus(
        tenantId,
        existing.id,
        existing.version,
        'approved',
        {
          providerTransactionId: intent.providerTransactionId,
          providerEventId: intent.providerEventId,
          actor,
        },
      );
      const updated = await tx.appointments.updateStatus(
        tenantId,
        appointment.id,
        appointment.version,
        {
          status: appointment.status === 'pending_payment' ? 'confirmed' : appointment.status,
          paymentStatus: 'approved',
          latestPaymentTransactionId: approved.id,
          paidAmount: existing.amount,
        },
        actor,
      );
      const entries = buildLedgerForApprovedCharge({ transaction: approved, appointment: updated });
      for (const entry of entries) {
        await tx.ledger.create(entry);
      }
      return { handled: true, transaction: approved, appointment: updated };
    }

    const declined = await tx.paymentTransactions.updateStatus(
      tenantId,
      existing.id,
      existing.version,
      'declined',
      { providerEventId: intent.providerEventId, actor },
    );
    await tx.timeSlots.removeForAppointment(tenantId, appointment.id);
    const updated = await tx.appointments.updateStatus(
      tenantId,
      appointment.id,
      appointment.version,
      { status: 'expired', paymentStatus: 'rejected' },
      actor,
    );
    const entries = buildLedgerForRejectedPayment({ transaction: declined, appointment: updated });
    for (const entry of entries) {
      await tx.ledger.create(entry);
    }
    return { handled: true, transaction: declined, appointment: updated };
  }

  async reconcilePayment(input: { tenantId: string; appointmentId: string; actor?: string }): Promise<PaymentEventResult> {
    const result = await this.uow.withTransaction(async (tx) => {
      const appointment = await tx.appointments.findById(input.tenantId, input.appointmentId);
      if (!appointment) return { handled: false, reason: 'unknown_reference' as const };
      if (appointment.status !== 'pending_payment' || appointment.paymentStatus !== 'pending') {
        return { handled: false, reason: 'pending' as const };
      }

      const reconciled = await this.#reconcileReferences(tx, {
        tenantId: input.tenantId,
        appointment,
        actor: input.actor ?? 'payment-gateway',
      });
      return reconciled ?? { handled: false, reason: 'pending' as const };
    });

    if (
      result.handled &&
      result.appointment?.status === 'confirmed' &&
      result.transaction?.status === 'approved' &&
      this.notifications
    ) {
      const tenant = await this.repos.tenants
        .findById(result.appointment.tenantId)
        .catch(() => null);
      await this.notifications
        .notifyAppointmentEvent({
          appointment: result.appointment,
          tenant: tenant ?? undefined,
          type: 'confirmation',
          paidAmount: result.transaction.amount,
        })
        .catch(() => undefined);
    }

    return result;
  }

  /** El pago completo usa la referencia `-F`; reconciliar solo la del anticipo
   *  deja cobros aprobados sin contabilizar cuando no llega el webhook. */
  async #reconcileReferences(
    tx: TransactionRepositories,
    input: { tenantId: string; appointment: Appointment; actor: string },
  ): Promise<PaymentEventResult | null> {
    const base = input.appointment.paymentReference;
    if (!base) return null;
    for (const reference of [base, `${base}-F`]) {
      const payment = await tx.paymentTransactions.findByInternalReference(input.tenantId, reference);
      if (!payment || payment.status !== 'pending') continue;
      const remote = await this.gateway.fetchChargeStatus({ internalReference: reference });
      if (!remote || remote.status === 'pending') continue;
      return this.applyChargeEvent(
        tx,
        payment,
        input.appointment,
        {
          providerTransactionId: remote.providerTransactionId,
          providerEventId: `reconcile:${reference}:${remote.providerTransactionId}`,
          status: remote.status,
        },
        input.actor,
      );
    }
    return null;
  }

  async expirePendingPayments(input?: { now?: string; maxToProcess?: number }): Promise<ExpiryResult> {
    const nowIso = input?.now ?? new Date().toISOString();
    const nowMs = Date.parse(nowIso);
    const cutoffIso = new Date(nowMs - 120_000).toISOString();
    const candidates = await this.repos.appointments.findPendingOlderThan(cutoffIso, input?.maxToProcess ?? 500);

    let expired = 0;
    let refundRequested = 0;
    let reconciled = 0;
    let skipped = 0;
    let failed = 0;

    for (const appt of candidates) {
      const tenant = await this.repos.tenants.findById(appt.tenantId);
      if (!tenant) {
        failed += 1;
        continue;
      }
      const timeoutMs = HOLD_TTL_MS;
      const createdMs = new Date(appt.createdAt ?? appt.startTime).getTime();
      if (!Number.isFinite(createdMs) || nowMs - createdMs < timeoutMs) {
        skipped += 1;
        continue;
      }

      try {
        let reconciledEvent: PaymentEventResult | undefined;
        await this.uow.withTransaction(async (tx) => {
          const fresh = await tx.appointments.findById(appt.tenantId, appt.id);
          if (!fresh || fresh.status !== 'pending_payment') return 'skipped' as const;

          const payment = fresh.paymentReference
            ? await tx.paymentTransactions.findByInternalReference(appt.tenantId, fresh.paymentReference)
            : null;

          if (payment && payment.status === 'approved') {
            await tx.timeSlots.removeForAppointment(appt.tenantId, fresh.id);
            const refund = await this.gateway.createRefund({
              tenantId: appt.tenantId,
              appointmentId: fresh.id,
              internalReference: `${fresh.paymentReference}-R`,
              amount: payment.amount,
              currency: fresh.serviceSnapshot.currency,
              idempotencyKey: `scheduler-refund-${fresh.id}`,
              metadata: { providerTransactionId: payment.providerTransactionId },
            });
            await tx.paymentTransactions.create(
              {
                id: hexId(),
                tenantId: appt.tenantId,
                appointmentId: fresh.id,
                provider: this.gateway.name,
                providerTransactionId: refund.providerTransactionId,
                internalReference: `${fresh.paymentReference}-R`,
                operation: 'refund',
                amount: payment.amount,
                currency: fresh.serviceSnapshot.currency as import('../../../domain/entities/types').Currency,
                status: 'pending',
                version: 1,
              },
              'scheduler',
            );
            await tx.appointments.updateStatus(
              appt.tenantId,
              fresh.id,
              fresh.version,
              { status: 'expired', paymentStatus: 'pending' },
              'scheduler',
            );
            refundRequested += 1;
            return 'refunded' as const;
          }

          try {
            const paymentEvent = await this.#reconcileReferences(tx, {
              tenantId: appt.tenantId,
              appointment: fresh,
              actor: 'scheduler',
            });
            if (paymentEvent) {
              reconciledEvent = paymentEvent;
              reconciled += 1;
              return 'reconciled' as const;
            }
          } catch {
            // si el proveedor no responde, se deja expirar bajo el flujo normal
          }

          await tx.timeSlots.removeForAppointment(appt.tenantId, fresh.id);
          const updated = await tx.appointments.updateStatus(
            appt.tenantId,
            fresh.id,
            fresh.version,
            { status: 'expired', paymentStatus: 'rejected' },
            'scheduler',
          );
          if (payment) {
            await tx.paymentTransactions.updateStatus(
              appt.tenantId,
              payment.id,
              payment.version,
              'declined',
              { actor: 'scheduler' },
            );
          }
          const rejected = await tx.appointments.findById(appt.tenantId, fresh.id);
          const entries = buildLedgerForRejectedPayment({
            transaction: payment ?? undefined,
            appointment: rejected ?? updated,
            actor: 'scheduler',
          });
          for (const entry of entries) {
            await tx.ledger.create(entry);
          }
          expired += 1;
          return 'rejected' as const;
        });

        // B-02: Emitir confirmación cuando el cron reconcilia un pago pendiente que resultó aprobado
        if (
          reconciledEvent?.handled &&
          reconciledEvent.appointment?.status === 'confirmed' &&
          reconciledEvent.transaction?.status === 'approved' &&
          this.notifications
        ) {
          await this.notifications
            .notifyAppointmentEvent({
              appointment: reconciledEvent.appointment,
              tenant,
              type: 'confirmation',
              paidAmount: reconciledEvent.transaction.amount,
            })
            .catch(() => undefined);
        }
      } catch {
        failed += 1;
      }
    }

    return { scanned: candidates.length, expired, refundRequested, reconciled, skipped, failed };
  }

  async repairTimeSlots(): Promise<{ tenants: number; removed: number }> {
    const tenants = await this.repos.tenants.list();
    let removed = 0;
    for (const tenant of tenants) {
      const [occupiedAppointmentIds, activeBlockIds] = await Promise.all([
        this.repos.appointments.findOccupiedIds(tenant.tenantId),
        this.repos.availabilityBlocks.findActiveIds(tenant.tenantId),
      ]);
      const result = await this.repos.timeSlots.removeOrphans(
        tenant.tenantId,
        occupiedAppointmentIds,
        activeBlockIds,
      );
      removed += result.removed;
    }
    return { tenants: tenants.length, removed };
  }
}
