import { Appointment, Cancellation } from '../entities/appointment';
import { AvailabilityBlock, TimeSlot } from '../entities/availability';
import { Professional, Service } from '../entities/catalog';
import { LedgerEntry, PaymentTransaction } from '../entities/payments';
import { Notification } from '../entities/notifications';
import { Plan, Tenant, TenantLifecycleRequest, TenantLifecycleStatus } from '../entities/tenant';
import { PlatformUser, TenantUser } from '../entities/notifications';
import { ProfessionalInvitation } from '../entities/invitations';
import { UserProfile } from '../entities/profile';
import { PendingRegistration } from '../entities/pending-registration';
import { RefundCase } from '../entities/refund-cases';
import { AppointmentStatus, NotificationChannel, NotificationType, SlotOccupation } from '../entities/types';

export interface Page<T> {
  items: T[];
}

export interface PlanRepository {
  findById(id: string): Promise<Plan | null>;
  findByCode(code: string): Promise<Plan | null>;
  listActive(): Promise<Plan[]>;
  create(plan: Plan, actor: string): Promise<Plan>;
}

export interface TenantRepository {
  findBySlug(slug: string): Promise<Tenant | null>;
  findById(tenantId: string): Promise<Tenant | null>;
  list(includeDeleted?: boolean): Promise<Tenant[]>;
  create(tenant: Tenant, actor: string): Promise<Tenant>;
  update(tenant: Tenant, actor: string): Promise<Tenant>;
  softDelete(tenantId: string, actor: string): Promise<void>;
  setLifecycleRequest(
    tenantId: string,
    request: TenantLifecycleRequest | null,
    actor: string,
  ): Promise<void>;
  applyLifecycle(
    tenantId: string,
    status: Exclude<TenantLifecycleStatus, 'active'>,
    actor: string,
  ): Promise<Tenant>;
}

/**
 * Recursos binarios del tenant (logos). Se guardan fuera del documento
 * `tenants` para que las lecturas del negocio no arrastren la imagen.
 */
export interface TenantLogoAsset {
  tenantId: string;
  data: Buffer;
  contentType: string;
  version: number;
  updatedAt: string;
}

export interface TenantAssetRepository {
  findLogo(tenantId: string): Promise<TenantLogoAsset | null>;
  saveLogo(input: {
    tenantId: string;
    data: Buffer;
    contentType: string;
    version: number;
  }): Promise<void>;
  deleteLogo(tenantId: string): Promise<void>;
  findPhoto(tenantId: string, professionalId: string): Promise<TenantLogoAsset | null>;
  savePhoto(input: {
    tenantId: string;
    professionalId: string;
    data: Buffer;
    contentType: string;
    version: number;
  }): Promise<void>;
  deletePhoto(tenantId: string, professionalId: string): Promise<void>;
}

export interface ServiceRepository {
  findByTenant(tenantId: string, includeInactive?: boolean): Promise<Service[]>;
  findById(tenantId: string, id: string): Promise<Service | null>;
  create(service: Service, actor: string): Promise<Service>;
  update(service: Service, expectedVersion: number, actor: string): Promise<Service>;
  softDelete(tenantId: string, id: string, expectedVersion: number, actor: string): Promise<void>;
}

export interface ProfessionalRepository {
  findByTenant(tenantId: string, includeInactive?: boolean): Promise<Professional[]>;
  findById(tenantId: string, id: string): Promise<Professional | null>;
  findByKeycloakUserId(tenantId: string, keycloakUserId: string): Promise<Professional | null>;
  create(professional: Professional, actor: string): Promise<Professional>;
  update(
    professional: Professional,
    expectedVersion: number,
    actor: string,
  ): Promise<Professional>;
  softDelete(
    tenantId: string,
    id: string,
    expectedVersion: number,
    actor: string,
  ): Promise<void>;
}

export interface AppointmentRepository {
  findById(tenantId: string, id: string): Promise<Appointment | null>;
  findByReference(tenantId: string, reference: string): Promise<Appointment | null>;
  findByIdempotencyKey(tenantId: string, key: string): Promise<Appointment | null>;
  findPendingOlderThan(cutoffIso: string, limit?: number): Promise<Appointment[]>;
  findUpcomingByTenant(tenantId: string, from: string, to?: string): Promise<Appointment[]>;
  listByTenant(tenantId: string, from?: string, to?: string): Promise<Appointment[]>;
  countByTenant(tenantId: string, since?: string): Promise<number>;
  findByProfessional(tenantId: string, professionalId: string, from: string, to: string): Promise<Appointment[]>;
  findOverlapping(tenantId: string, professionalId: string, from: string, to: string): Promise<Appointment[]>;
  findOverlappingByTenant(tenantId: string, from: string, to: string): Promise<Appointment[]>;
  findOccupiedIds(tenantId: string): Promise<string[]>;
  findHistoryByClient(
    input: { tenantId: string; clientId?: string; phone?: string; email?: string; documentId?: string },
  ): Promise<Appointment[]>;
  create(appointment: Appointment, actor: string): Promise<Appointment>;
  updateStatus(
    tenantId: string,
    id: string,
    expectedVersion: number,
    patch: {
      status: AppointmentStatus;
      paymentStatus?: import('../entities/types').PaymentStatus;
      latestPaymentTransactionId?: string;
      paymentReference?: string;
      paidAmount?: number;
      cancellation?: Cancellation;
    },
    actor: string,
  ): Promise<Appointment>;
}

export interface AvailabilityBlockRepository {
  findActiveByProfessional(
    tenantId: string,
    professionalId: string,
    from: string,
    to: string,
  ): Promise<AvailabilityBlock[]>;
  findActiveIds(tenantId: string): Promise<string[]>;
  create(block: AvailabilityBlock, actor: string): Promise<AvailabilityBlock>;
  updateStatus(tenantId: string, id: string, expectedVersion: number, status: 'active' | 'cancelled', actor: string): Promise<AvailabilityBlock>;
}

export interface TimeSlotRepository {
  findOccupiedWithinRange(
    tenantId: string,
    professionalId: string,
    from: string,
    to: string,
  ): Promise<TimeSlot[]>;
  insertMany(slots: TimeSlot[]): Promise<void>;
  removeForBlock(tenantId: string, blockId: string): Promise<void>;
  removeForAppointment(tenantId: string, appointmentId: string): Promise<void>;
  insertSlotIfFree(slot: TimeSlot): Promise<boolean>;
  removeOrphans(
    tenantId: string,
    occupiedAppointmentIds: string[],
    activeBlockIds: string[],
  ): Promise<{ removed: number }>;
  occupationByRange(
    tenantId: string,
    professionalIds: string[],
    from: string,
    to: string,
  ): Promise<Map<string, { occupationType: SlotOccupation; start: number; end: number }[]>>;
}

export interface PaymentTransactionRepository {
  findByProviderEvent(provider: string, eventId: string): Promise<PaymentTransaction | null>;
  findByInternalReference(tenantId: string | undefined, reference: string): Promise<PaymentTransaction | null>;
  findById(tenantId: string, id: string): Promise<PaymentTransaction | null>;
  create(transaction: PaymentTransaction, actor: string): Promise<PaymentTransaction>;
  updateStatus(
    tenantId: string,
    id: string,
    expectedVersion: number,
    status: PaymentTransaction['status'],
    options?: {
      providerTransactionId?: string;
      providerEventId?: string;
      actor?: string;
    },
  ): Promise<PaymentTransaction>;
}

export interface LedgerRepository {
  create(entry: LedgerEntry): Promise<LedgerEntry>;
  findByTenant(tenantId: string, limit?: number): Promise<LedgerEntry[]>;
  /** Todos los asientos con timestamp en [from, to) (ISO), del más reciente al más antiguo. */
  findByTenantRange(tenantId: string, from: string, to: string): Promise<LedgerEntry[]>;
  findByAppointment(tenantId: string, appointmentId: string): Promise<LedgerEntry[]>;
}

export interface NotificationRepository {
  create(notification: Notification): Promise<Notification>;
  markSent(id: string, providerMessageId?: string): Promise<void>;
  markFailed(id: string, error: string): Promise<void>;
  markFallbackSent?(id: string, providerMessageId?: string, error?: string): Promise<void>;
  findByAppointmentTypeChannel?(
    tenantId: string,
    appointmentId: string,
    type: NotificationType,
    channel: NotificationChannel,
  ): Promise<Notification | null>;
  findByAppointment?(tenantId: string, appointmentId: string): Promise<Notification[]>;
}

export interface TenantUserRepository {
  findByKeycloakAndTenant(tenantId: string, keycloakUserId: string): Promise<TenantUser[]>;
  findByIdentity(keycloakUserId: string): Promise<TenantUser[]>;
  createOrUpdate(user: TenantUser): Promise<void>;
}

export interface PlatformUserRepository {
  findByKeycloakUserId(keycloakUserId: string): Promise<PlatformUser | null>;
  create(user: PlatformUser): Promise<void>;
}

export interface UserProfileRepository {
  findByKeycloakUserId(keycloakUserId: string): Promise<UserProfile | null>;
  findByPhone(phoneDigits: string): Promise<UserProfile | null>;
  findByVerificationToken(token: string): Promise<UserProfile | null>;
  upsert(profile: UserProfile): Promise<UserProfile>;
  deleteByKeycloakUserId(keycloakUserId: string): Promise<boolean>;
}

export interface ProfessionalInvitationRepository {
  create(invitation: ProfessionalInvitation): Promise<ProfessionalInvitation>;
  findById(id: string): Promise<ProfessionalInvitation | null>;
  findPendingByUserAndTenant(
    keycloakUserId: string,
    tenantId: string,
  ): Promise<ProfessionalInvitation | null>;
  listByUser(keycloakUserId: string): Promise<ProfessionalInvitation[]>;
  save(invitation: ProfessionalInvitation): Promise<ProfessionalInvitation>;
}

export interface PendingRegistrationRepository {
  create(registration: PendingRegistration): Promise<void>;
  findById(id: string): Promise<PendingRegistration | null>;
  findByPhone(phoneDigits: string): Promise<PendingRegistration | null>;
  findByEmail(email: string): Promise<PendingRegistration | null>;
  deleteById(id: string): Promise<boolean>;
  deleteByPhone(phoneDigits: string): Promise<boolean>;
  markAsVerified(id: string): Promise<void>;
  markCompleted(id: string, data: { keycloakUserId: string; completedAt: string }): Promise<void>;
  incrementAttempts(id: string, attempts: number): Promise<void>;
}

export interface RefundCaseRepository {
  findById(tenantId: string, id: string): Promise<RefundCase | null>;
  findByAppointment(tenantId: string, appointmentId: string): Promise<RefundCase[]>;
  listByTenant(tenantId: string): Promise<RefundCase[]>;
  create(refundCase: RefundCase, actor: string): Promise<RefundCase>;
  update(
    tenantId: string,
    id: string,
    expectedVersion: number,
    patch: Partial<Omit<RefundCase, 'id' | 'tenantId' | 'version'>>,
    actor: string,
  ): Promise<RefundCase>;
}

export interface AuditLogRepository {
  record(entry: {
    eventId: string;
    tenantId?: string | null;
    collection: string;
    documentId: string;
    operation: 'insert' | 'update' | 'replace' | 'delete';
    actor: string;
    before?: unknown;
    after?: unknown;
  }): Promise<void>;
}
