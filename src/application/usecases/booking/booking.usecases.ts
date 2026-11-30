import { ConflictError, DomainError, ForbiddenError, NotFoundError, ValidationError } from '../../../shared/errors';
import { Appointment, AvailabilityBlock, BookingIntent, ClientInfo } from '../../../domain/entities';
import {
  AppointmentRepository,
  AvailabilityBlockRepository,
  ProfessionalRepository,
  ServiceRepository,
  TenantRepository,
  PlanRepository,
  TimeSlotRepository,
  PaymentTransactionRepository,
} from '../../../domain/ports/repositories';
import { PaymentGatewayProvider } from '../../../domain/ports/gateways';
import { UnitOfWork } from '../../../domain/ports/unit-of-work';
import {
  buildServiceSnapshot,
  clientInfoFrom,
  computeAdvance,
  defaultSource,
} from '../../../domain/rules/booking-rules';
import { applyCancellationPolicy, buildCancellation } from '../../../domain/rules/cancellation-rules';
import { weeklyScheduleForDay } from '../../../domain/rules/availability-rules';
import { resolveBookingPolicy } from '../../../domain/rules/booking-capacity';
import { utcLocalStartMs } from '../../../shared/timezone';
import { normalizePhoneE164 } from '../../../shared/phone';
import { hexId, reference, uuid } from '../../../shared/id';
import { CancellationRequestedBy, AppointmentStatus } from '../../../domain/entities/types';
import { NotificationsUseCases } from '../notifications/notifications.usecases';
import { RefundCasesUseCases } from '../refunds/refund-cases.usecases';
import { RefundBankInput } from '../../../domain/rules/refund-rules';
import { RefundDestination } from '../../../domain/entities';

const OCCUPIED_STATUSES: AppointmentStatus[] = ['confirmed', 'pending_payment'];

export interface BookingResult {
  appointment: Appointment;
  intent: BookingIntent;
  replay: boolean;
}

export class BookingUseCases {
  constructor(
    private readonly repos: {
      tenants: TenantRepository;
      plans: PlanRepository;
      services: ServiceRepository;
      professionals: ProfessionalRepository;
      appointments: AppointmentRepository;
      timeSlots: TimeSlotRepository;
      availabilityBlocks: AvailabilityBlockRepository;
      paymentTransactions: PaymentTransactionRepository;
    },
    private readonly uow: UnitOfWork,
    private readonly gateway: PaymentGatewayProvider,
    private readonly notifications?: NotificationsUseCases,
    private readonly refundCases?: RefundCasesUseCases,
  ) {}

  async createAppointment(input: {
    tenantId: string;
    serviceId: string;
    professionalId: string;
    startTime: string;
    notes?: string;
    clientInfo: {
      name: string;
      phone?: string;
      phoneCountryCode?: string;
      email?: string;
      documentType?: string;
      documentId?: string;
      habeasDataConsent: boolean;
      habeasDataConsentAt?: string;
      clientId?: string;
      ip?: string;
      userAgent?: string;
    };
    source?: 'web' | 'whatsapp' | 'admin';
    idempotencyKey?: string;
    payment?: { type?: 'CARD' | 'NEQUI' | 'PSE'; token?: string; installments?: number };
    actor: string;
  }): Promise<BookingResult> {
    const tenant = await this.repos.tenants.findById(input.tenantId);
    if (!tenant) throw new NotFoundError('Tenant', input.tenantId);
    if (tenant.bookingStatus !== 'active') {
      throw new ConflictError('TENANT_NOT_ACTIVE', 'tenant is not accepting bookings');
    }

    const plan = await this.repos.plans.findByCode(tenant.planId);
    if (!plan) throw new NotFoundError('Plan', tenant.planId);

    const service = await this.repos.services.findById(input.tenantId, input.serviceId);
    if (!service || !service.active) throw new NotFoundError('Service', input.serviceId);

    const professional = await this.repos.professionals.findById(input.tenantId, input.professionalId);
    if (!professional || !professional.active || !professional.serviceIds.includes(service.id)) {
      throw new ValidationError('professional does not offer this service', { professionalId: input.professionalId });
    }

    const startMs = new Date(input.startTime).getTime();
    if (!Number.isFinite(startMs)) throw new ValidationError('startTime is invalid');
    if (startMs <= Date.now()) throw new ValidationError('startTime must be in the future');

    const granularity = tenant.settings.slotGranularityMinutes;
    const durationMs = service.durationMinutes * 60_000;
    const endMs = startMs + durationMs;
    const bookingPolicy = resolveBookingPolicy(tenant);

    const date = new Date(startMs);
    const dayStart = utcLocalStartMs(
      tenant.timezone,
      date.getFullYear(),
      date.getMonth() + 1,
      date.getDate(),
    );
    const weekday = new Date(dayStart).getUTCDay();
    const intervals = weeklyScheduleForDay(professional.schedule, weekday);
    if (intervals.length === 0) throw new ValidationError('professional does not work that weekday');
    const withinShift = intervals.some((w) => {
      const [sh = 0, sm = 0] = w.start.split(':').map(Number);
      const [eh = 0, em = 0] = w.end.split(':').map(Number);
      const s = dayStart + ((sh * 60 + sm) / granularity) * granularity * 60_000;
      const e = dayStart + ((eh * 60 + em) / granularity) * granularity * 60_000;
      return startMs >= s && endMs <= e;
    });
    if (!withinShift) throw new ValidationError('requested slot is outside the professional working hours');

    if (startMs % (granularity * 60_000) !== 0) {
      throw new ValidationError(`startTime must be aligned to ${granularity} minute slots`);
    }

    // La repetición se resuelve antes que el cruce de horarios: si no, la cita original
    // ocupa el slot y el reintento recibe un AVAILABILITY_CONFLICT falso.
    // Solo se busca cuando el cliente envía la clave (una generada aquí nunca existe).
    const idempotencyKey = input.idempotencyKey ?? `${input.actor}-${uuid()}`;
    if (input.idempotencyKey) {
      const existing = await this.repos.appointments.findByIdempotencyKey(input.tenantId, idempotencyKey);
      if (existing) {
        return {
          appointment: existing,
          intent: await this.buildIntent({
            tenantId: input.tenantId,
            advanceAmount: computeAdvance({ service, plan, tenantSettings: tenant.settings }),
            currency: tenant.currency,
            paymentReference: existing.paymentReference ?? '',
          }),
          replay: true,
        };
      }
    }

    const conflicts = bookingPolicy.mode === 'capacity'
      ? await this.findCapacityConflict(
          input.tenantId,
          professional.id,
          startMs,
          endMs,
          bookingPolicy.capacityPerSlot,
        )
      : await this.findOverlaps(input.tenantId, professional.id, startMs, endMs);
    if (conflicts) {
      throw new ConflictError('AVAILABILITY_CONFLICT', 'slot is no longer available');
    }

    const clientInfo = clientInfoFrom(input.clientInfo);
    const advanceAmount = computeAdvance({ service, plan, tenantSettings: tenant.settings });
    const paymentReference = reference('RSV');

    const source = input.payment?.token
      ? await this.chargeCardSource({
          tenantId: input.tenantId,
          internalReference: paymentReference,
          advanceAmount,
          currency: tenant.currency,
          idempotencyKey,
          serviceId: service.id,
          professionalId: professional.id,
          clientInfo,
          payment: input.payment,
        })
      : await this.hostedIntentSource({
          tenantId: input.tenantId,
          internalReference: paymentReference,
          advanceAmount,
          currency: tenant.currency,
        });

    const now = new Date().toISOString();
    const appointment: Appointment = {
      id: hexId(),
      tenantId: input.tenantId,
      professionalId: professional.id,
      serviceId: service.id,
      serviceSnapshot: buildServiceSnapshot(service),
      commissionRateSnapshot: plan.commissionRate,
      planIdSnapshot: plan.code,
      idempotencyKey,
      source: defaultSource(input.source),
      paymentReference,
      clientInfo,
      notes: input.notes,
      startTime: new Date(startMs).toISOString(),
      endTime: new Date(endMs).toISOString(),
      status: advanceAmount === 0 ? 'confirmed' : 'pending_payment',
      paymentStatus: advanceAmount === 0 ? 'approved' : 'pending',
      needsReassignment: false,
      version: 1,
    };

    const result = await this.uow.withTransaction(async (tx) => {
      const created = await tx.appointments.create(appointment, input.actor);
      await tx.paymentTransactions.create(
        {
          id: hexId(),
          tenantId: input.tenantId,
          appointmentId: created.id,
          provider: this.gateway.name,
          providerTransactionId: source.kind === 'charge' ? source.providerTransactionId : undefined,
          internalReference: paymentReference,
          operation: 'charge',
          amount: advanceAmount,
          currency: tenant.currency,
          status: advanceAmount === 0 ? 'approved' : 'pending',
          version: 1,
        },
        input.actor,
      );
      // En modo capacidad compartida no se reservan time_slots por profesional:
      // la concurrencia se controla contando reservas contra capacityPerSlot.
      if (bookingPolicy.mode === 'exclusive') {
        const slotStarts: number[] = [];
        for (let t = startMs; t < endMs; t += granularity * 60_000) slotStarts.push(t);
        await tx.timeSlots.insertMany(
          slotStarts.map((t, i) => ({
            id: hexId(),
            tenantId: input.tenantId,
            professionalId: professional.id,
            slotStart: new Date(t).toISOString(),
            occupationType: 'appointment' as const,
            appointmentId: created.id,
            createdAt: now,
            ...(i === 0 ? {} : { blockId: undefined }),
          })),
        );
      }
      return created;
    }).catch((err: unknown) => {
      if (isDuplicateKey(err)) {
        throw new ConflictError('AVAILABILITY_CONFLICT', 'slot was just booked by another user');
      }
      throw err;
    });

    // B-02: Si el servicio no requiere anticipo (advanceAmount === 0), la cita nace confirmada y dispara confirmación
    if (result.status === 'confirmed' && this.notifications) {
      await this.notifications
        .notifyAppointmentEvent({
          appointment: result,
          tenant,
          type: 'confirmation',
          paidAmount: 0,
        })
        .catch(() => undefined);
    }

    return {
      appointment: result,
      intent: {
        advanceAmount,
        currency: tenant.currency,
        paymentReference,
        ...(source.kind === 'charge'
          ? { providerTransactionId: source.providerTransactionId }
          : {
              chargeMode: source.chargeMode,
              publicKey: source.publicKey,
              amountInCents: source.amountInCents,
              signatureIntegrity: source.signatureIntegrity,
            }),
      },
      replay: false,
    };
  }

  /**
   * En negocios de capacidad compartida (cafés, restaurantes), el límite no es
   * el profesional sino el aforo del negocio en esa franja. Los bloqueos del
   * profesional asignado sí se respetan.
   */
  private async findCapacityConflict(
    tenantId: string,
    professionalId: string,
    startMs: number,
    endMs: number,
    capacity: number,
  ): Promise<boolean> {
    const from = new Date(startMs).toISOString();
    const to = new Date(endMs).toISOString();
    const [appointments, blocks] = await Promise.all([
      this.repos.appointments.findOverlappingByTenant(tenantId, from, to),
      this.repos.availabilityBlocks.findActiveByProfessional(tenantId, professionalId, from, to),
    ]);
    const overlaps = (s: number, e: number) => s < endMs && e > startMs;
    if (blocks.some((b) => overlaps(new Date(b.startTime).getTime(), new Date(b.endTime).getTime()))) {
      return true;
    }
    const concurrent = appointments.filter(
      (a) => OCCUPIED_STATUSES.includes(a.status) &&
        overlaps(new Date(a.startTime).getTime(), new Date(a.endTime).getTime()),
    ).length;
    return concurrent >= Math.max(1, capacity);
  }

  private async findOverlaps(
    tenantId: string,
    professionalId: string,
    startMs: number,
    endMs: number,
  ): Promise<boolean> {
    const [appointments, blocks] = await Promise.all([
      this.repos.appointments.findOverlapping(
        tenantId,
        professionalId,
        new Date(startMs).toISOString(),
        new Date(endMs).toISOString(),
      ),
      this.repos.availabilityBlocks.findActiveByProfessional(
        tenantId,
        professionalId,
        new Date(startMs).toISOString(),
        new Date(endMs).toISOString(),
      ),
    ]);
    const overlaps = (s: number, e: number) => s < endMs && e > startMs;
    const apptConflict = appointments.some(
      (a) =>
        OCCUPIED_STATUSES.includes(a.status) &&
        overlaps(new Date(a.startTime).getTime(), new Date(a.endTime).getTime()),
    );
    const blockConflict = blocks.some((b) =>
      overlaps(new Date(b.startTime).getTime(), new Date(b.endTime).getTime()),
    );
    return apptConflict || blockConflict;
  }

  private async chargeCardSource(input: {
    tenantId: string;
    internalReference: string;
    advanceAmount: number;
    currency: string;
    idempotencyKey: string;
    serviceId: string;
    professionalId: string;
    clientInfo: ClientInfo;
    payment: { type?: 'CARD' | 'NEQUI' | 'PSE'; token?: string; installments?: number };
  }): Promise<{ kind: 'charge'; providerTransactionId: string }> {
    const charge = await this.gateway.createCharge({
      tenantId: input.tenantId,
      appointmentId: '',
      internalReference: input.internalReference,
      amount: input.advanceAmount,
      currency: input.currency,
      idempotencyKey: input.idempotencyKey,
      metadata: {
        serviceId: input.serviceId,
        professionalId: input.professionalId,
        customerEmail: input.clientInfo.email,
        customerIp: input.clientInfo.ip,
        paymentMethodType: input.payment?.type ?? 'CARD',
        token: input.payment.token,
        installments: input.payment?.installments,
      },
    });
    return { kind: 'charge', providerTransactionId: charge.providerTransactionId };
  }

  private async hostedIntentSource(input: {
    tenantId: string;
    internalReference: string;
    advanceAmount: number;
    currency: string;
  }): Promise<
    | { kind: 'intent'; chargeMode: 'hosted'; publicKey: string; amountInCents: number; signatureIntegrity: string }
    | { kind: 'intent'; chargeMode: 'demo'; amountInCents: number; signatureIntegrity?: undefined; publicKey?: undefined }
  > {
    const intent = await this.gateway.buildChargeIntent({
      tenantId: input.tenantId,
      internalReference: input.internalReference,
      amount: input.advanceAmount,
      currency: input.currency,
    });
    if (intent.mode === 'hosted') {
      return {
        kind: 'intent',
        chargeMode: 'hosted',
        publicKey: intent.publicKey,
        amountInCents: intent.amountInCents,
        signatureIntegrity: intent.signatureIntegrity,
      };
    }
    return { kind: 'intent', chargeMode: 'demo', amountInCents: intent.amountInCents };
  }

  private async buildIntent(input: {
    tenantId: string;
    advanceAmount: number;
    currency: string;
    paymentReference: string;
  }): Promise<BookingIntent> {
    const intent = await this.hostedIntentSource({
      tenantId: input.tenantId,
      internalReference: input.paymentReference,
      advanceAmount: input.advanceAmount,
      currency: input.currency,
    });
    const base: BookingIntent = {
      advanceAmount: input.advanceAmount,
      currency: input.currency,
      paymentReference: input.paymentReference,
    };
    return {
      ...base,
      chargeMode: intent.chargeMode,
      publicKey: intent.publicKey,
      amountInCents: intent.amountInCents,
      signatureIntegrity: intent.signatureIntegrity,
    };
  }

  async cancelAppointment(input: {
    tenantId: string;
    appointmentId: string;
    requestedBy: CancellationRequestedBy;
    reason?: string;
    actor: string;
    /** Si se indica, la cita debe pertenecer a este profesional (cancelación desde su agenda). */
    professionalId?: string;
    /** Destino elegido por el cliente; por defecto el método de pago original. */
    destination?: RefundDestination;
    /** Datos bancarios cifrados en el caso cuando el destino es otra cuenta. */
    bank?: RefundBankInput;
    /** El bot solo cancela dentro de la ventana con devolución; fuera de ella se solicita desde la plataforma. */
    requireRefundEligible?: boolean;
    /** Alternativa de propiedad para citas creadas por WhatsApp, que no tienen clientId. */
    clientPhone?: string;
  }): Promise<Appointment> {
    const appointment = await this.repos.appointments.findById(input.tenantId, input.appointmentId);
    if (!appointment) throw new NotFoundError('Appointment', input.appointmentId);
    if (input.professionalId && appointment.professionalId !== input.professionalId) {
      throw new ForbiddenError('appointment does not belong to this professional');
    }
    const phoneMatch = input.clientPhone
      ? appointment.clientInfo?.phone === (normalizePhoneE164(input.clientPhone) ?? input.clientPhone)
      : false;
    if (
      input.requestedBy === 'client' &&
      appointment.clientInfo?.clientId !== input.actor &&
      !phoneMatch
    ) {
      throw new ForbiddenError('appointment does not belong to the caller');
    }
    if (['cancelled', 'completed', 'no_show', 'expired'].includes(appointment.status)) {
      throw new ConflictError('APPOINTMENT_TERMINAL', `appointment is already ${appointment.status}`);
    }

    const tenant = await this.repos.tenants.findById(input.tenantId);
    if (!tenant) throw new NotFoundError('Tenant', input.tenantId);

    // Solo hay algo que reembolsar si el anticipo fue cobrado: una cita en pending_payment
    // nunca llegó a la pasarela y pedirle un reembolso fallaría o devolvería dinero inexistente.
    const advanceAmount =
      appointment.clientInfo && appointment.paymentStatus === 'approved'
        ? computeAdvanceFromAppointment(appointment, tenant.settings.advancePaymentPercentage)
        : 0;
    const decision = applyCancellationPolicy({
      startTime: appointment.startTime,
      cancelledAt: new Date().toISOString(),
      cancellationToleranceHours: tenant.settings.cancellationToleranceHours,
      advanceAmount,
      requestedBy: input.requestedBy,
      processingFeeRate: 0,
      refundRateWithinWindow: 1,
    });
    if (input.requireRefundEligible && decision.refundAmount <= 0) {
      throw new ConflictError('OUTSIDE_CANCELLATION_WINDOW', 'cancellation requires refund eligibility');
    }

    const destination = input.destination ?? 'original';
    let refundTransactionId: string | undefined;
    if (decision.refundAmount > 0 && destination === 'original') {
      // El anticipo puede quedar como sesión pendiente; el cobro real está en
      // latestPaymentTransactionId (por ejemplo, el pago completo del bot).
      const original = appointment.latestPaymentTransactionId
        ? await this.repos.paymentTransactions.findById(input.tenantId, appointment.latestPaymentTransactionId)
        : appointment.paymentReference
          ? await this.repos.paymentTransactions.findByInternalReference(input.tenantId, appointment.paymentReference)
          : null;
      const refund = await this.gateway.createRefund({
        tenantId: input.tenantId,
        appointmentId: appointment.id,
        internalReference: `${appointment.paymentReference}-R`,
        amount: decision.refundAmount,
        currency: tenant.currency,
        idempotencyKey: `refund-${appointment.id}`,
        metadata: original?.providerTransactionId
          ? { providerTransactionId: original.providerTransactionId }
          : undefined,
      });
      refundTransactionId = refund.providerTransactionId;
    }

    const cancelled = await this.uow.withTransaction(async (tx) => {
      await tx.timeSlots.removeForAppointment(input.tenantId, appointment.id);
      return tx.appointments.updateStatus(
        input.tenantId,
        appointment.id,
        appointment.version,
        {
          status: 'cancelled',
          paymentStatus: decision.refundAmount > 0 ? 'pending' : appointment.paymentStatus,
          cancellation: buildCancellation(decision, input.requestedBy, input.reason, new Date().toISOString()),
        },
        input.actor,
      );
    });

    if (refundTransactionId) {
      await this.uow.withTransaction(async (tx) => {
        return tx.paymentTransactions.create(
          {
            id: hexId(),
            tenantId: input.tenantId,
            appointmentId: appointment.id,
            provider: this.gateway.name,
            providerTransactionId: refundTransactionId,
            internalReference: `${appointment.paymentReference}-R`,
            operation: 'refund',
            amount: decision.refundAmount,
            currency: tenant.currency,
            status: 'pending',
            version: 1,
          },
          input.actor,
        );
      });
    }

    if (this.refundCases && decision.refundAmount > 0) {
      await this.refundCases.createCancellationCase({
        appointment,
        tenant,
        decision,
        reason: input.reason,
        bank: input.bank,
        destination,
        actor: input.actor,
      });
    }

    // B-02: Emitir notificación de cancelación por el puerto correspondiente
    if (this.notifications) {
      await this.notifications
        .notifyAppointmentEvent({
          appointment: cancelled,
          tenant,
          type: 'cancellation',
        })
        .catch(() => undefined);
    }

    return cancelled;
  }

  async getAppointment(tenantId: string, appointmentId: string): Promise<Appointment> {
    const appointment = await this.repos.appointments.findById(tenantId, appointmentId);
    if (!appointment) throw new NotFoundError('Appointment', appointmentId);
    return appointment;
  }

  async createAvailabilityBlock(input: {
    tenantId: string;
    professionalId: string;
    startTime: string;
    endTime: string;
    reason?: string;
    actor: string;
  }): Promise<AvailabilityBlock> {
    const tenant = await this.repos.tenants.findById(input.tenantId);
    if (!tenant) throw new NotFoundError('Tenant', input.tenantId);
    const professional = await this.repos.professionals.findById(input.tenantId, input.professionalId);
    if (!professional || !professional.active) {
      throw new NotFoundError('Professional', input.professionalId);
    }
    const startMs = new Date(input.startTime).getTime();
    const endMs = new Date(input.endTime).getTime();
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
      throw new ValidationError('startTime/endTime are invalid');
    }
    if (endMs <= startMs) throw new ValidationError('endTime must be after startTime');
    if (startMs <= Date.now()) throw new ValidationError('startTime must be in the future');
    const granularity = tenant.settings.slotGranularityMinutes;
    if (startMs % (granularity * 60_000) !== 0) {
      throw new ValidationError(`startTime must be aligned to ${granularity} minute slots`);
    }

    const block: AvailabilityBlock = {
      id: hexId(),
      tenantId: input.tenantId,
      professionalId: professional.id,
      startTime: new Date(startMs).toISOString(),
      endTime: new Date(endMs).toISOString(),
      reason: input.reason,
      status: 'active',
      version: 1,
    };

    return this.uow.withTransaction(async (tx) => {
      const created = await tx.availabilityBlocks.create(block, input.actor);
      const now = new Date().toISOString();
      const slotStarts: number[] = [];
      for (let t = startMs; t < endMs; t += granularity * 60_000) slotStarts.push(t);
      await tx.timeSlots.insertMany(
        slotStarts.map((t) => ({
          id: hexId(),
          tenantId: input.tenantId,
          professionalId: professional.id,
          slotStart: new Date(t).toISOString(),
          occupationType: 'block' as const,
          blockId: created.id,
          createdAt: now,
        })),
      );
      return created;
    }).catch((err: unknown) => {
      if (isDuplicateKey(err)) {
        throw new ConflictError('AVAILABILITY_CONFLICT', 'block overlaps an existing booking');
      }
      throw err;
    });
  }
}

function computeAdvanceFromAppointment(appointment: Appointment, advancePct: number): number {
  return Math.round((appointment.serviceSnapshot.price * advancePct) / 100 * 100) / 100;
}

function isDuplicateKey(err: unknown): boolean {
  return (
    err instanceof DomainError === false &&
    (err as { code?: number | string })?.code === 11000
  );
}
