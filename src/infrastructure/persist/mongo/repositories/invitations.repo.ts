import { ClientSession, Db } from 'mongodb';
import { ProfessionalInvitation } from '../../../../domain/entities/invitations';
import { ProfessionalInvitationRepository } from '../../../../domain/ports/repositories';
import { coll } from './base';

type InvitationDoc = Record<string, any>;

function toDomain(doc: InvitationDoc | null): ProfessionalInvitation | null {
  if (!doc) return null;
  return {
    id: String(doc._id),
    tenantId: String(doc.tenant_id),
    businessName: String(doc.business_name ?? ''),
    keycloakUserId: String(doc.keycloak_user_id),
    email: String(doc.email ?? ''),
    name: String(doc.name ?? ''),
    ...(doc.title ? { title: String(doc.title) } : {}),
    serviceIds: Array.isArray(doc.service_ids) ? doc.service_ids.map(String) : [],
    ...(doc.weekly_schedule ? { weeklySchedule: doc.weekly_schedule } : {}),
    status: doc.status === 'accepted' || doc.status === 'rejected' ? doc.status : 'pending',
    createdAt: new Date(doc.created_at).toISOString(),
    ...(doc.responded_at ? { respondedAt: new Date(doc.responded_at).toISOString() } : {}),
  };
}

function toDoc(invitation: ProfessionalInvitation): InvitationDoc {
  return {
    _id: invitation.id,
    tenant_id: invitation.tenantId,
    business_name: invitation.businessName,
    keycloak_user_id: invitation.keycloakUserId,
    email: invitation.email,
    name: invitation.name,
    ...(invitation.title ? { title: invitation.title } : {}),
    service_ids: invitation.serviceIds,
    ...(invitation.weeklySchedule ? { weekly_schedule: invitation.weeklySchedule } : {}),
    status: invitation.status,
    created_at: new Date(invitation.createdAt),
    ...(invitation.respondedAt ? { responded_at: new Date(invitation.respondedAt) } : {}),
  };
}

export class ProfessionalInvitationMongoRepository implements ProfessionalInvitationRepository {
  private readonly collection;

  constructor(db: Db, private readonly session?: ClientSession) {
    this.collection = coll(db, 'professional_invitations') as unknown as import('mongodb').Collection<any>;
  }

  async create(invitation: ProfessionalInvitation): Promise<ProfessionalInvitation> {
    await this.collection.insertOne(toDoc(invitation), { session: this.session });
    return invitation;
  }

  async findById(id: string): Promise<ProfessionalInvitation | null> {
    return toDomain(await this.collection.findOne({ _id: id }, { session: this.session }));
  }

  async findPendingByUserAndTenant(
    keycloakUserId: string,
    tenantId: string,
  ): Promise<ProfessionalInvitation | null> {
    return toDomain(
      await this.collection.findOne(
        { keycloak_user_id: keycloakUserId, tenant_id: tenantId, status: 'pending' },
        { session: this.session },
      ),
    );
  }

  async listByUser(keycloakUserId: string): Promise<ProfessionalInvitation[]> {
    const docs = await this.collection
      .find({ keycloak_user_id: keycloakUserId }, { session: this.session })
      .sort({ created_at: -1 })
      .toArray();
    return docs.map((doc) => toDomain(doc as InvitationDoc)!);
  }

  async save(invitation: ProfessionalInvitation): Promise<ProfessionalInvitation> {
    await this.collection.replaceOne({ _id: invitation.id }, toDoc(invitation), {
      session: this.session,
    });
    return invitation;
  }
}
