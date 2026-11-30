import { Appointment, RefundCase, RefundDestination, RefundEvidence, Tenant } from '../../../domain/entities';
import {
  AppointmentRepository,
  PaymentTransactionRepository,
  RefundCaseRepository,
  TenantRepository,
} from '../../../domain/ports/repositories';
import { PaymentGatewayProvider } from '../../../domain/ports/gateways';
import { UnitOfWork } from '../../../domain/ports/unit-of-work';
import { CancellationDecision } from '../../../domain/rules/cancellation-rules';
import {
  canRequestRefund,
  encryptRefundBank,
  normalizeRefundEvidence,
  RefundBankInput,
  RefundEvidenceInput,
} from '../../../domain/rules/refund-rules';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../../shared/errors';
import { decryptBankAccount } from '../../../shared/crypto';
import { hexId } from '../../../shared/id';

export interface RefundCaseDto {
  id: string;
  tenantId: string;
  appointmentId: string;
  category: RefundCase['category'];
  status: RefundCase['status'];
  amount: number;
  currency: string;
  reason?: string;
  clientMessage?: string;
  ownerResponse?: string;
  evidence: RefundEvidence[];
  destination: RefundDestination;
  client: RefundCase['client'];
  serviceName: string;
  startTime: string;
  paymentReference?: string;
  adminNote?: string;
  refundReference?: string;
  decidedAt?: string;
  createdAt: string;
  bankAccountLast4?: string;
  bank?: { bankName: string; accountNumber: string };
}

export class RefundCasesUseCases {
  constructor(
    private readonly repos: {
      refundCases: RefundCaseRepository;
      appointments: AppointmentRepository;
      tenants: TenantRepository;
      paymentTransactions: PaymentTransactionRepository;
    },
    private readonly uow: UnitOfWork,
    private readonly gateway: PaymentGatewayProvider,
  ) {}

  /** Caso creado al cancelar: al método original o, si se pidió otra cuenta, pendiente de revisión. */
  async createCancellationCase(input: {
    appointment: Appointment;
    tenant: Tenant;
    decision: CancellationDecision;
    reason?: string;
    bank?: RefundBankInput;
    destination: RefundDestination;
    actor: string;
  }): Promise<void> {
    const existing = await this.repos.refundCases.findByAppointment(
      input.appointment.tenantId,
      input.appointment.id,
    );
    if (existing.some((item) => item.category === 'cancellation')) return;

    const bank = input.destination === 'bank' ? encryptRefundBank(input.bank) : undefined;
    if (input.destination === 'bank' && !bank) {
      throw new ValidationError('bank details are required for a new account refund');
    }

    const now = new Date().toISOString();
    const refunded = input.destination === 'original';
    await this.repos.refundCases.create(
      {
        id: hexId(),
        tenantId: input.appointment.tenantId,
        appointmentId: input.appointment.id,
        category: 'cancellation',
        status: refunded
          ? input.decision.refundAmount > 0 ? 'refunded' : 'rejected'
          : 'pending',
        amount: input.decision.refundAmount,
        currency: input.tenant.currency,
        reason: input.reason,
        evidence: [],
        destination: input.destination,
        ...bank,
        client: {
          name: input.appointment.clientInfo.name,
          email: input.appointment.clientInfo.email,
          phone: input.appointment.clientInfo.phone,
        },
        serviceName: input.appointment.serviceSnapshot.name,
        startTime: input.appointment.startTime,
        paymentReference: input.appointment.paymentReference,
        refundReference: refunded
          ? `${input.appointment.paymentReference ?? input.appointment.id}-R`
          : undefined,
        decidedAt: refunded ? now : undefined,
        decidedBy: refunded ? input.actor : undefined,
        createdAt: now,
        version: 1,
      },
      input.actor,
    );
  }

  /** Caso "con estudio": el cliente describe el incumplimiento y aporta pruebas. */
  async createStudyCase(input: {
    tenantId: string;
    appointmentId: string;
    clientId: string;
    message: string;
    evidence?: RefundEvidenceInput[];
    destination: RefundDestination;
    bank?: RefundBankInput;
  }): Promise<RefundCaseDto> {
    const appointment = await this.repos.appointments.findById(input.tenantId, input.appointmentId);
    if (!appointment) throw new NotFoundError('Appointment', input.appointmentId);
    if (appointment.clientInfo?.clientId !== input.clientId) {
      throw new ForbiddenError('appointment does not belong to the caller');
    }
    if (appointment.paymentStatus !== 'approved') {
      throw new ValidationError('only paid appointments can request a refund');
    }
    const tenant = await this.repos.tenants.findById(input.tenantId);
    if (!tenant) throw new NotFoundError('Tenant', input.tenantId);

    if (!canRequestRefund({
      startTime: appointment.startTime,
      status: appointment.status,
      paymentStatus: appointment.paymentStatus,
      cancellationToleranceHours: tenant.settings.cancellationToleranceHours,
    })) {
      throw new ConflictError(
        'REFUND_NOT_ELIGIBLE',
        'cancellation is still available for this appointment',
      );
    }

    const open = await this.repos.refundCases.findByAppointment(input.tenantId, appointment.id);
    if (open.some((item) => item.category === 'study' && item.status === 'pending')) {
      throw new ConflictError('REFUND_CASE_EXISTS', 'an open review case already exists');
    }

    const message = input.message.trim();
    if (message.length < 20 || message.length > 2000) {
      throw new ValidationError('message must be between 20 and 2000 characters');
    }
    const now = new Date().toISOString();
    const bank = input.destination === 'bank' ? encryptRefundBank(input.bank) : undefined;
    if (input.destination === 'bank' && !bank) {
      throw new ValidationError('bank details are required for a new account refund');
    }

    const created = await this.repos.refundCases.create(
      {
        id: hexId(),
        tenantId: input.tenantId,
        appointmentId: appointment.id,
        category: 'study',
        status: 'pending',
        amount: advanceFor(appointment, tenant),
        currency: tenant.currency,
        clientMessage: message,
        evidence: normalizeRefundEvidence(input.evidence, 'client', now),
        destination: input.destination,
        ...bank,
        client: {
          name: appointment.clientInfo.name,
          email: appointment.clientInfo.email,
          phone: appointment.clientInfo.phone,
        },
        serviceName: appointment.serviceSnapshot.name,
        startTime: appointment.startTime,
        paymentReference: appointment.paymentReference,
        createdAt: now,
        version: 1,
      },
      input.clientId,
    );
    return toDto(created);
  }

  listForOwner(tenantId: string): Promise<RefundCaseDto[]> {
    return this.repos.refundCases.listByTenant(tenantId).then((rows) => rows.map((row) => toDto(row)));
  }

  async respondAsOwner(input: {
    tenantId: string;
    caseId: string;
    message: string;
    evidence?: RefundEvidenceInput[];
    actor: string;
  }): Promise<RefundCaseDto> {
    const refundCase = await this.get(input.tenantId, input.caseId);
    if (refundCase.status !== 'pending') {
      throw new ConflictError('REFUND_CASE_CLOSED', 'case is already resolved');
    }
    const message = input.message.trim();
    if (message.length > 2000) throw new ValidationError('message is too long');
    const updated = await this.repos.refundCases.update(
      input.tenantId,
      refundCase.id,
      refundCase.version,
      {
        ownerResponse: message,
        evidence: [...refundCase.evidence, ...normalizeRefundEvidence(input.evidence, 'owner', new Date().toISOString())],
      },
      input.actor,
    );
    return toDto(updated);
  }

  listForAdmin(tenantId: string): Promise<RefundCaseDto[]> {
    return this.repos.refundCases.listByTenant(tenantId).then((rows) => rows.map((row) => toDto(row)));
  }

  async getForAdmin(tenantId: string, caseId: string): Promise<RefundCaseDto> {
    const refundCase = await this.get(tenantId, caseId);
    const bank = refundCase.bankAccountEncrypted && refundCase.bankNameEncrypted
      ? {
          bankName: decryptBankAccount(refundCase.bankNameEncrypted),
          accountNumber: decryptBankAccount(refundCase.bankAccountEncrypted),
        }
      : undefined;
    return { ...toDto(refundCase), bank };
  }

  /**
   * Al método original lo ejecuta la pasarela; a una cuenta nueva la aprueba el
   * administrador y se paga fuera de la pasarela, dejando rastro en el caso.
   */
  async decideAsAdmin(input: {
    tenantId: string;
    caseId: string;
    approve: boolean;
    note?: string;
    actor: string;
  }): Promise<RefundCaseDto> {
    const refundCase = await this.get(input.tenantId, input.caseId);
    if (refundCase.status !== 'pending') {
      throw new ConflictError('REFUND_CASE_CLOSED', 'case is already resolved');
    }
    const decidedAt = new Date().toISOString();
    if (!input.approve) {
      const rejected = await this.repos.refundCases.update(
        input.tenantId,
        refundCase.id,
        refundCase.version,
        { status: 'rejected', adminNote: input.note?.trim(), decidedAt, decidedBy: input.actor },
        input.actor,
      );
      return toDto(rejected);
    }
    if (refundCase.destination === 'bank' && !refundCase.bankAccountEncrypted) {
      throw new ValidationError('bank details are missing for this refund');
    }

    let refundReference: string | undefined;
    if (refundCase.destination === 'original') {
      const original = refundCase.paymentReference
        ? await this.repos.paymentTransactions.findByInternalReference(
            input.tenantId,
            refundCase.paymentReference,
          )
        : null;
      const refund = await this.gateway.createRefund({
        tenantId: input.tenantId,
        appointmentId: refundCase.appointmentId,
        internalReference: `${refundCase.paymentReference ?? refundCase.id}-R-STUDY`,
        amount: refundCase.amount,
        currency: refundCase.currency,
        idempotencyKey: `refund-case-${refundCase.id}`,
        metadata: original?.providerTransactionId
          ? { providerTransactionId: original.providerTransactionId }
          : undefined,
      });
      refundReference = refund.providerTransactionId;

      await this.uow.withTransaction((tx) =>
        tx.paymentTransactions.create(
          {
            id: hexId(),
            tenantId: input.tenantId,
            appointmentId: refundCase.appointmentId,
            provider: this.gateway.name,
            providerTransactionId: refund.providerTransactionId,
            internalReference: `${refundCase.paymentReference ?? refundCase.id}-R-STUDY`,
            operation: 'refund',
            amount: refundCase.amount,
            currency: refundCase.currency as 'COP' | 'USD',
            status: 'pending',
            version: 1,
          },
          input.actor,
        ),
      );
    }

    const approved = await this.repos.refundCases.update(
      input.tenantId,
      refundCase.id,
      refundCase.version,
      {
        status: 'refunded',
        adminNote: input.note?.trim(),
        refundReference,
        decidedAt,
        decidedBy: input.actor,
      },
      input.actor,
    );
    return toDto(approved);
  }

  private async get(tenantId: string, caseId: string): Promise<RefundCase> {
    const refundCase = await this.repos.refundCases.findById(tenantId, caseId);
    if (!refundCase) throw new NotFoundError('RefundCase', caseId);
    return refundCase;
  }
}

function advanceFor(appointment: Appointment, tenant: Tenant): number {
  if (appointment.paidAmount && appointment.paidAmount > 0) return appointment.paidAmount;
  return Math.round(
    (appointment.serviceSnapshot.price * tenant.settings.advancePaymentPercentage) / 100 * 100,
  ) / 100;
}

function toDto(refundCase: RefundCase): RefundCaseDto {
  return {
    id: refundCase.id,
    tenantId: refundCase.tenantId,
    appointmentId: refundCase.appointmentId,
    category: refundCase.category,
    status: refundCase.status,
    amount: refundCase.amount,
    currency: refundCase.currency,
    reason: refundCase.reason,
    clientMessage: refundCase.clientMessage,
    ownerResponse: refundCase.ownerResponse,
    evidence: refundCase.evidence,
    destination: refundCase.destination,
    client: refundCase.client,
    serviceName: refundCase.serviceName,
    startTime: refundCase.startTime,
    paymentReference: refundCase.paymentReference,
    adminNote: refundCase.adminNote,
    refundReference: refundCase.refundReference,
    decidedAt: refundCase.decidedAt,
    createdAt: refundCase.createdAt,
    // El banco y la cuenta nunca salen en respuestas de owner/cliente; solo la máscara.
    bankAccountLast4: refundCase.bankAccountLast4,
  };
}
