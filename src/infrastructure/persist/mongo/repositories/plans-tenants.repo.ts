import { ClientSession, Db } from 'mongodb';
import { ConflictError, NotFoundError } from '../../../../shared/errors';
import { Plan, Tenant, TenantLifecycleRequest } from '../../../../domain/entities';
import { PlanRepository, TenantRepository } from '../../../../domain/ports/repositories';
import { auditCreate, assertUpdated, coll, occUpdate } from './base';
import { bsonId, bsonInt, bsonMoney } from '../bson';
import { planToDomain, tenantToDomain } from '../mappers/mappers';

export interface PlanDoc {
  _id: import('mongodb').ObjectId;
  name: string;
  code: string;
  commission_rate: import('bson').Decimal128;
  fixed_fee: import('bson').Decimal128;
  active: boolean;
  version: import('bson').Int32;
  [key: string]: unknown;
}

export class PlanMongoRepository implements PlanRepository {
  private readonly collection;
  constructor(db: Db, private readonly session?: ClientSession) {
    this.collection = coll(db, 'plans');
  }

  async findById(id: string): Promise<Plan | null> {
    const doc = await this.collection.findOne({ _id: bsonId(id) }, { session: this.session });
    return doc ? planToDomain(doc as unknown as PlanDoc) : null;
  }

  async findByCode(code: string): Promise<Plan | null> {
    const doc = await this.collection.findOne({ code }, { session: this.session });
    return doc ? planToDomain(doc as unknown as PlanDoc) : null;
  }

  async listActive(): Promise<Plan[]> {
    const docs = await this.collection.find({ active: true }, { session: this.session }).sort({ name: 1 }).toArray();
    return docs.map((d) => planToDomain(d as unknown as PlanDoc));
  }

  async create(plan: Plan, actor: string): Promise<Plan> {
    const doc = auditCreate(
      {
        name: plan.name,
        code: plan.code,
        commission_rate: bsonMoney(plan.commissionRate),
        fixed_fee: bsonMoney(plan.fixedFee),
        active: plan.active,
      },
      actor,
    );
    try {
      const res = await this.collection.insertOne(doc, { session: this.session });
      return planToDomain({ ...doc, _id: res.insertedId } as unknown as PlanDoc);
    } catch (err) {
      if ((err as { code?: number })?.code === 11000) {
        throw new ConflictError('PLAN_EXISTS', `plan code ${plan.code} already exists`);
      }
      throw err;
    }
  }
}

export interface TenantDoc {
  _id: import('mongodb').ObjectId;
  tenant_id: string;
  slug: string;
  name: string;
  plan_id: import('mongodb').ObjectId;
  plan_code: string;
  timezone: string;
  currency: string;
  settings: Record<string, unknown>;
  booking_status: string;
  version: import('bson').Int32;
  [key: string]: unknown;
}

export class TenantMongoRepository implements TenantRepository {
  private readonly collection;
  constructor(db: Db, private readonly session?: ClientSession) {
    this.collection = coll(db, 'tenants');
  }

  async findBySlug(slug: string): Promise<Tenant | null> {
    const doc = await this.collection.findOne(
      { slug, deleted_at: null },
      { session: this.session },
    );
    return doc ? tenantToDomain(doc as unknown as TenantDoc) : null;
  }

  async findById(tenantId: string): Promise<Tenant | null> {
    const doc = await this.collection.findOne(
      { tenant_id: tenantId, deleted_at: null },
      { session: this.session },
    );
    return doc ? tenantToDomain(doc as unknown as TenantDoc) : null;
  }

  async list(includeDeleted = false): Promise<Tenant[]> {
    const docs = await this.collection
      .find(includeDeleted ? {} : { deleted_at: null }, { session: this.session })
      .sort({ name: 1 })
      .toArray();
    return docs.map((d) => tenantToDomain(d as unknown as TenantDoc));
  }

  private serializeSettings(settings: Tenant['settings']): Record<string, unknown> {
    return {
      default_language: settings.defaultLanguage,
      active_languages: settings.activeLanguages,
      slot_granularity_minutes: bsonInt(settings.slotGranularityMinutes),
      cancellation_tolerance_hours: bsonInt(settings.cancellationToleranceHours),
      payment_timeout_minutes: bsonInt(settings.paymentTimeoutMinutes),
      advance_payment_percentage: bsonInt(settings.advancePaymentPercentage),
      preferred_notification_channel: settings.preferredNotificationChannel,
      reminder_hours: bsonInt(settings.reminderHours),
      ...(settings.whatsappPhoneNumberId
        ? { whatsapp_phone_number_id: settings.whatsappPhoneNumberId }
        : {}),
      ...(settings.bookingMode ? { booking_mode: settings.bookingMode } : {}),
      ...(settings.capacityPerSlot
        ? { capacity_per_slot: bsonInt(settings.capacityPerSlot) }
        : {}),
      ...(settings.bankAccountEncrypted ? { bank_account_encrypted: settings.bankAccountEncrypted } : {}),
      ...(settings.bankAccountLast4 ? { bank_account_last4: settings.bankAccountLast4 } : {}),
      ...(settings.bankName ? { bank_name: settings.bankName } : {}),
    };
  }

  async create(tenant: Tenant, actor: string): Promise<Tenant> {
    const plan = await this.collection.db.collection('plans').findOne({ code: tenant.planId }, { session: this.session });
    if (!plan) throw new NotFoundError('Plan', tenant.planId);
    const settings = this.serializeSettings(tenant.settings);
    const doc = auditCreate(
      {
        tenant_id: tenant.tenantId,
        slug: tenant.slug,
        name: tenant.name,
        plan_id: plan._id,
        plan_code: plan.code as string,
        timezone: tenant.timezone,
        currency: tenant.currency,
        country: tenant.country,
        category: tenant.category,
        city: tenant.city,
        tagline: tenant.tagline,
        description: tenant.description,
        logo_url: tenant.logoUrl ?? null,
        cover_url: tenant.coverUrl ?? null,
        brand_color: tenant.brandColor ?? null,
        address: tenant.address,
        phone: tenant.phone,
        legal_accepted_at: tenant.legalAcceptance?.acceptedAt ?? null,
        legal_version: tenant.legalAcceptance?.version ?? null,
        settings,
        booking_status: tenant.bookingStatus,
        status: tenant.status ?? 'active',
        archived_at: null,
        lifecycle_request: null,
        deleted_at: null,
      },
      actor,
    );
    try {
      const res = await this.collection.insertOne(doc, { session: this.session });
      return tenantToDomain({ ...doc, _id: res.insertedId } as unknown as TenantDoc);
    } catch (err) {
      if ((err as { code?: number })?.code === 11000) {
        throw new ConflictError('TENANT_CONFLICT', `tenant slug/tenant_id already exists`);
      }
      throw err;
    }
  }

  async update(tenant: Tenant, actor: string): Promise<Tenant> {
    const updated = await occUpdate(
      this.collection,
      { _id: bsonId(tenant.id) },
      tenant.version,
      {
        name: tenant.name,
        tagline: tenant.tagline,
        description: tenant.description,
        country: tenant.country,
        category: tenant.category,
        city: tenant.city,
        address: tenant.address,
        phone: tenant.phone,
        logo_url: tenant.logoUrl ?? null,
        cover_url: tenant.coverUrl ?? null,
        brand_color: tenant.brandColor ?? null,
        settings: this.serializeSettings(tenant.settings),
        booking_status: tenant.bookingStatus,
      },
      actor,
      this.session,
    );
    assertUpdated(tenant.id, updated);
    const doc = await this.collection.findOne({ _id: bsonId(tenant.id) }, { session: this.session });
    return tenantToDomain((doc ?? updated) as unknown as TenantDoc);
  }

  async softDelete(tenantId: string, actor: string): Promise<void> {
    const tenant = await this.findById(tenantId);
    if (!tenant) throw new NotFoundError('Tenant', tenantId);
    await occUpdate(
      this.collection,
      { _id: bsonId(tenant.id) },
      tenant.version,
      { deleted_at: new Date(), status: 'deleted' },
      actor,
      this.session,
    );
  }

  async setLifecycleRequest(
    tenantId: string,
    request: TenantLifecycleRequest | null,
    actor: string,
  ): Promise<void> {
    const tenant = await this.findById(tenantId);
    if (!tenant) throw new NotFoundError('Tenant', tenantId);
    await occUpdate(
      this.collection,
      { _id: bsonId(tenant.id) },
      tenant.version,
      {
        lifecycle_request: request
          ? {
              action: request.action,
              token_hash: request.tokenHash,
              expires_at: request.expiresAt,
            }
          : null,
      },
      actor,
      this.session,
    );
  }

  async applyLifecycle(
    tenantId: string,
    status: 'archived' | 'deleted',
    actor: string,
  ): Promise<Tenant> {
    const tenant = await this.findById(tenantId);
    if (!tenant) throw new NotFoundError('Tenant', tenantId);
    const now = new Date();
    const updated = await occUpdate(
      this.collection,
      { _id: bsonId(tenant.id) },
      tenant.version,
      {
        status,
        archived_at: status === 'archived' ? now : null,
        deleted_at: status === 'deleted' ? now : null,
        booking_status: 'suspended',
        lifecycle_request: null,
      },
      actor,
      this.session,
    );
    return tenantToDomain((updated ?? tenant) as unknown as TenantDoc);
  }
}