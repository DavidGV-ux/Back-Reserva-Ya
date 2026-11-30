export type RefundCategory = 'cancellation' | 'study';
export type RefundCaseStatus = 'pending' | 'approved' | 'refunded' | 'rejected';
export type RefundEvidenceAuthor = 'client' | 'owner';
export type RefundDestination = 'original' | 'bank';

export interface RefundEvidence {
  name: string;
  contentType: string;
  dataUrl: string;
  size: number;
  uploadedBy: RefundEvidenceAuthor;
  createdAt: string;
}

export interface RefundCase {
  id: string;
  tenantId: string;
  appointmentId: string;
  category: RefundCategory;
  status: RefundCaseStatus;
  amount: number;
  currency: string;
  reason?: string;
  clientMessage?: string;
  ownerResponse?: string;
  evidence: RefundEvidence[];
  destination: RefundDestination;
  bankNameEncrypted?: string;
  bankAccountEncrypted?: string;
  bankAccountLast4?: string;
  client: { name: string; email?: string; phone?: string };
  serviceName: string;
  startTime: string;
  paymentReference?: string;
  adminNote?: string;
  refundReference?: string;
  decidedAt?: string;
  decidedBy?: string;
  createdAt: string;
  version: number;
}
