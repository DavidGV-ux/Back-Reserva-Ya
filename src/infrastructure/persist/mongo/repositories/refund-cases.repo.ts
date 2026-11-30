import { ClientSession, Db } from 'mongodb';
import { RefundCase } from '../../../../domain/entities';
import { RefundCaseRepository } from '../../../../domain/ports/repositories';
import { assertUpdated, auditCreate, coll, occUpdate } from './base';
import { bsonId, bsonMoney, isoToDate } from '../bson';
import { refundCaseToDomain } from '../mappers/mappers';

type Patch = Parameters<RefundCaseRepository['update']>[3];

function evidenceToDoc(items: RefundCase['evidence']) {
  return items.map((item) => ({
    name: item.name,
    content_type: item.contentType,
    data_url: item.dataUrl,
    size: item.size,
    uploaded_by: item.uploadedBy,
    created_at: isoToDate(item.createdAt),
  }));
}

function patchToDoc(patch: Patch): Record<string, unknown> {
  const doc: Record<string, unknown> = {};
  if (patch.status !== undefined) doc.status = patch.status;
  if (patch.reason !== undefined) doc.reason = patch.reason;
  if (patch.clientMessage !== undefined) doc.client_message = patch.clientMessage;
  if (patch.ownerResponse !== undefined) doc.owner_response = patch.ownerResponse;
  if (patch.evidence !== undefined) doc.evidence = evidenceToDoc(patch.evidence);
  if (patch.adminNote !== undefined) doc.admin_note = patch.adminNote;
  if (patch.refundReference !== undefined) doc.refund_reference = patch.refundReference;
  if (patch.decidedAt !== undefined) doc.decided_at = isoToDate(patch.decidedAt);
  if (patch.decidedBy !== undefined) doc.decided_by = patch.decidedBy;
  return doc;
}

export class RefundCaseMongoRepository implements RefundCaseRepository {
  private readonly collection;

  constructor(db: Db, private readonly session?: ClientSession) {
    this.collection = coll(db, 'refund_cases');
  }

  async findById(tenantId: string, id: string): Promise<RefundCase | null> {
    const doc = await this.collection.findOne(
      { _id: bsonId(id), tenant_id: tenantId },
      { session: this.session },
    );
    return doc ? refundCaseToDomain(doc) : null;
  }

  async findByAppointment(tenantId: string, appointmentId: string): Promise<RefundCase[]> {
    const docs = await this.collection
      .find({ tenant_id: tenantId, appointment_id: bsonId(appointmentId) }, { session: this.session })
      .sort({ created_at: -1 })
      .toArray();
    return docs.map(refundCaseToDomain);
  }

  async listByTenant(tenantId: string): Promise<RefundCase[]> {
    const docs = await this.collection
      .find({ tenant_id: tenantId }, { session: this.session })
      .sort({ created_at: -1 })
      .toArray();
    return docs.map(refundCaseToDomain);
  }

  async create(refundCase: RefundCase, actor: string): Promise<RefundCase> {
    const doc = auditCreate(
      {
        tenant_id: refundCase.tenantId,
        appointment_id: bsonId(refundCase.appointmentId),
        category: refundCase.category,
        status: refundCase.status,
        amount: bsonMoney(refundCase.amount),
        currency: refundCase.currency,
        ...(refundCase.reason ? { reason: refundCase.reason } : {}),
        ...(refundCase.clientMessage ? { client_message: refundCase.clientMessage } : {}),
        evidence: evidenceToDoc(refundCase.evidence),
        destination: refundCase.destination,
        ...(refundCase.bankNameEncrypted ? { bank_name_encrypted: refundCase.bankNameEncrypted } : {}),
        ...(refundCase.bankAccountEncrypted ? { bank_account_encrypted: refundCase.bankAccountEncrypted } : {}),
        ...(refundCase.bankAccountLast4 ? { bank_account_last4: refundCase.bankAccountLast4 } : {}),
        client: {
          name: refundCase.client.name,
          ...(refundCase.client.email ? { email: refundCase.client.email } : {}),
          ...(refundCase.client.phone ? { phone: refundCase.client.phone } : {}),
        },
        service_name: refundCase.serviceName,
        start_time: isoToDate(refundCase.startTime),
        ...(refundCase.paymentReference ? { payment_reference: refundCase.paymentReference } : {}),
      },
      actor,
    );
    const res = await this.collection.insertOne(doc, { session: this.session });
    return refundCaseToDomain({ ...doc, _id: res.insertedId });
  }

  async update(
    tenantId: string,
    id: string,
    expectedVersion: number,
    patch: Patch,
    actor: string,
  ): Promise<RefundCase> {
    const updated = await occUpdate(
      this.collection,
      { _id: bsonId(id), tenant_id: tenantId },
      expectedVersion,
      patchToDoc(patch),
      actor,
      this.session,
    );
    assertUpdated(id, updated);
    return refundCaseToDomain(updated!);
  }
}
