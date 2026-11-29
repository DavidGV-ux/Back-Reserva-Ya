import { NotFoundError, ValidationError } from '../../../shared/errors';
import {
  defaultWeeklySchedule,
  normalizeWeeklySchedule,
  Professional,
  Service,
  WeeklySchedule,
} from '../../../domain/entities/catalog';
import {
  AuditLogRepository,
  ProfessionalRepository,
  ServiceRepository,
  TenantAssetRepository,
  TenantLogoAsset,
  TenantRepository,
} from '../../../domain/ports/repositories';
import { hexId, uuid } from '../../../shared/id';
import { parseLogoDataUrl } from '../tenants/tenants.usecases';

export class CatalogUseCases {
  constructor(
    private readonly repos: {
      services: ServiceRepository;
      professionals: ProfessionalRepository;
      audit: AuditLogRepository;
      tenants: TenantRepository;
      tenantAssets: TenantAssetRepository;
    },
  ) {}

  async listServices(tenantId: string, includeInactive = false): Promise<Service[]> {
    return this.repos.services.findByTenant(tenantId, includeInactive);
  }

  async createService(input: {
    tenantId: string;
    actor: string;
    service: {
      name: string;
      description?: string;
      price: number;
      durationMinutes: number;
      currency: string;
    };
  }): Promise<Service> {
    const { price, durationMinutes } = input.service;
    if (!input.service.name.trim()) throw new ValidationError('service name is required');
    if (!Number.isFinite(price) || price < 0) throw new ValidationError('price must be >= 0');
    if (!Number.isInteger(durationMinutes) || durationMinutes < 1) {
      throw new ValidationError('durationMinutes must be a positive integer');
    }
    const service: Service = {
      id: hexId(),
      tenantId: input.tenantId,
      name: input.service.name,
      description: input.service.description,
      price,
      currency: input.service.currency as Service['currency'],
      durationMinutes,
      active: true,
      version: 1,
    };
    const created = await this.repos.services.create(service, input.actor);
    await this.repos.audit.record({
      eventId: uuid(),
      tenantId: input.tenantId,
      collection: 'services',
      documentId: service.id,
      operation: 'insert',
      actor: input.actor,
      after: service,
    });
    return created;
  }

  async updateService(input: {
    tenantId: string;
    id: string;
    actor: string;
    expectedVersion: number;
    patch: Partial<Pick<Service, 'name' | 'description' | 'price' | 'durationMinutes' | 'active'>>;
  }): Promise<Service> {
    const current = await this.repos.services.findById(input.tenantId, input.id);
    if (!current) throw new NotFoundError('Service', input.id);
    const updated: Service = { ...current, ...input.patch };
    const saved = await this.repos.services.update(updated, input.expectedVersion, input.actor);
    await this.repos.audit.record({
      eventId: uuid(),
      tenantId: input.tenantId,
      collection: 'services',
      documentId: input.id,
      operation: 'update',
      actor: input.actor,
      before: current,
      after: saved,
    });
    return saved;
  }

  async toggleService(input: {
    tenantId: string;
    id: string;
    actor: string;
    expectedVersion: number;
    active: boolean;
  }): Promise<Service> {
    return this.updateService({
      tenantId: input.tenantId,
      id: input.id,
      actor: input.actor,
      expectedVersion: input.expectedVersion,
      patch: { active: input.active },
    });
  }

  async deleteService(input: {
    tenantId: string;
    id: string;
    actor: string;
    expectedVersion: number;
  }): Promise<void> {
    await this.repos.services.softDelete(input.tenantId, input.id, input.expectedVersion, input.actor);
  }

  async listProfessionals(tenantId: string, serviceId?: string): Promise<Professional[]> {
    const all = await this.repos.professionals.findByTenant(tenantId, false);
    if (!serviceId) return all;
    return all.filter((p) => p.serviceIds.includes(serviceId));
  }

  async findProfessionalByKeycloakUserId(
    tenantId: string,
    keycloakUserId: string,
  ): Promise<Professional | null> {
    return this.repos.professionals.findByKeycloakUserId(tenantId, keycloakUserId);
  }

  async createProfessional(input: {
    tenantId: string;
    actor: string;
    professional: {
      name: string;
      title?: string;
      avatarUrl?: string;
      serviceIds: string[];
      schedule?: WeeklySchedule;
      keycloakUserId?: string;
    };
  }): Promise<Professional> {
    const serviceIds = input.professional.serviceIds;
    if (!input.professional.name.trim()) throw new ValidationError('professional name is required');
    if (!serviceIds?.length) throw new ValidationError('serviceIds must not be empty');
    for (const sid of new Set(serviceIds)) {
      const svc = await this.repos.services.findById(input.tenantId, sid);
      if (!svc) throw new NotFoundError('Service', sid);
    }
    if (input.professional.keycloakUserId) {
      throw new ValidationError(
        'keycloak_user_id is not allowed: link a user account via /professionals/invite',
      );
    }
    const professional: Professional = {
      id: hexId(),
      tenantId: input.tenantId,
      name: input.professional.name,
      title: input.professional.title,
      avatarUrl: input.professional.avatarUrl,
      serviceIds,
      schedule: input.professional.schedule
        ? normalizeWeeklySchedule(input.professional.schedule)
        : defaultWeeklySchedule(),
      active: true,
      keycloakUserId: input.professional.keycloakUserId,
      version: 1,
    };
    const created = await this.repos.professionals.create(professional, input.actor);
    await this.repos.audit.record({
      eventId: uuid(),
      tenantId: input.tenantId,
      collection: 'professionals',
      documentId: professional.id,
      operation: 'insert',
      actor: input.actor,
      after: professional,
    });
    return created;
  }

  async updateProfessional(input: {
    tenantId: string;
    id: string;
    actor: string;
    expectedVersion: number;
    patch: Partial<Pick<Professional, 'name' | 'title' | 'avatarUrl' | 'serviceIds' | 'schedule' | 'active' | 'keycloakUserId'>>;
  }): Promise<Professional> {
    const current = await this.repos.professionals.findById(input.tenantId, input.id);
    if (!current) throw new NotFoundError('Professional', input.id);
    const patch = { ...input.patch };
    if (patch.schedule) {
      patch.schedule = normalizeWeeklySchedule(patch.schedule);
    }
    if (patch.serviceIds) {
      if (!patch.serviceIds.length) throw new ValidationError('serviceIds must not be empty');
      for (const sid of new Set(patch.serviceIds)) {
        const svc = await this.repos.services.findById(input.tenantId, sid);
        if (!svc) throw new NotFoundError('Service', sid);
      }
    }
    const updated: Professional = { ...current, ...patch };
    const saved = await this.repos.professionals.update(updated, input.expectedVersion, input.actor);
    await this.repos.audit.record({
      eventId: uuid(),
      tenantId: input.tenantId,
      collection: 'professionals',
      documentId: input.id,
      operation: 'update',
      actor: input.actor,
      before: current,
      after: saved,
    });
    return saved;
  }

  /** Misma validación y caché versionada que el logo, pero por profesional. */
  async uploadProfessionalPhoto(input: {
    tenantId: string;
    professionalId: string;
    actor: string;
    expectedVersion: number;
    image: string;
  }): Promise<Professional> {
    const professional = await this.repos.professionals.findById(input.tenantId, input.professionalId);
    if (!professional) throw new NotFoundError('Professional', input.professionalId);
    const tenant = await this.repos.tenants.findById(input.tenantId);
    if (!tenant) throw new NotFoundError('Tenant', input.tenantId);
    const { data, contentType } = parseLogoDataUrl(input.image);
    const version = Date.now();
    await this.repos.tenantAssets.savePhoto({
      tenantId: input.tenantId,
      professionalId: input.professionalId,
      data,
      contentType,
      version,
    });
    return this.repos.professionals.update(
      {
        ...professional,
        avatarUrl: `/public/tenants/${encodeURIComponent(tenant.slug)}/professionals/${encodeURIComponent(input.professionalId)}/photo?v=${version}`,
      },
      input.expectedVersion,
      input.actor,
    );
  }

  async removeProfessionalPhoto(input: {
    tenantId: string;
    professionalId: string;
    actor: string;
    expectedVersion: number;
  }): Promise<Professional> {
    const professional = await this.repos.professionals.findById(input.tenantId, input.professionalId);
    if (!professional) throw new NotFoundError('Professional', input.professionalId);
    const updated = await this.repos.professionals.update(
      { ...professional, avatarUrl: undefined },
      input.expectedVersion,
      input.actor,
    );
    await this.repos.tenantAssets.deletePhoto(input.tenantId, input.professionalId);
    return updated;
  }

  async getPublicProfessionalPhoto(slug: string, professionalId: string): Promise<TenantLogoAsset | null> {
    const tenant = await this.repos.tenants.findBySlug(slug);
    if (!tenant) return null;
    return this.repos.tenantAssets.findPhoto(tenant.tenantId, professionalId);
  }

  async deleteProfessional(input: {
    tenantId: string;
    id: string;
    actor: string;
    expectedVersion: number;
  }): Promise<void> {
    await this.repos.professionals.softDelete(input.tenantId, input.id, input.expectedVersion, input.actor);
  }
}