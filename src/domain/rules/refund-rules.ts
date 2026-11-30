import { AppointmentStatus, PaymentStatus, RefundEvidence, RefundEvidenceAuthor } from '../entities';
import { ValidationError } from '../../shared/errors';
import { encryptBankAccount } from '../../shared/crypto';

export const REFUND_EVIDENCE_LIMITS = {
  maxFiles: 5,
  maxBytesPerFile: 2 * 1024 * 1024,
  maxTotalBytes: 8 * 1024 * 1024,
  allowedContentTypes: ['application/pdf', 'image/png', 'image/jpeg'],
} as const;

export interface RefundEvidenceInput {
  name: string;
  contentType: string;
  dataUrl: string;
}

export interface RefundBankInput {
  bankName: string;
  accountNumber: string;
}

const DATA_URL = /^data:(application\/pdf|image\/png|image\/jpeg);base64,([A-Za-z0-9+/]+={0,2})$/;

export function normalizeRefundEvidence(
  input: RefundEvidenceInput[] | undefined,
  uploadedBy: RefundEvidenceAuthor,
  at: string,
): RefundEvidence[] {
  if (!input?.length) return [];
  if (input.length > REFUND_EVIDENCE_LIMITS.maxFiles) {
    throw new ValidationError('too many evidence files', {
      limit: REFUND_EVIDENCE_LIMITS.maxFiles,
    });
  }

  let total = 0;
  return input.map((file) => {
    const match = DATA_URL.exec(file.dataUrl ?? '');
    if (!match) {
      throw new ValidationError('evidence must be a PDF, PNG or JPG data URL');
    }
    const contentType = match[1] ?? '';
    const bytes = Buffer.from(match[2] ?? '', 'base64').length;
    if (bytes === 0 || bytes > REFUND_EVIDENCE_LIMITS.maxBytesPerFile) {
      throw new ValidationError('evidence file exceeds the 2 MB limit', { size: bytes });
    }
    total += bytes;
    if (total > REFUND_EVIDENCE_LIMITS.maxTotalBytes) {
      throw new ValidationError('evidence exceeds the 8 MB total limit', { size: total });
    }
    return {
      name: (file.name ?? '').trim().slice(0, 120) || 'evidencia',
      contentType,
      dataUrl: file.dataUrl,
      size: bytes,
      uploadedBy,
      createdAt: at,
    };
  });
}

export function encryptRefundBank(input: RefundBankInput | undefined):
  | Pick<import('../entities').RefundCase, 'bankNameEncrypted' | 'bankAccountEncrypted' | 'bankAccountLast4'>
  | undefined {
  if (!input) return undefined;
  const bankName = String(input.bankName ?? '').trim();
  const accountNumber = String(input.accountNumber ?? '').trim();
  if (bankName.length < 2 || bankName.length > 80) {
    throw new ValidationError('bankName is invalid');
  }
  const digits = accountNumber.replace(/[\s-]/g, '');
  if (!/^\d{4,30}$/.test(digits)) {
    throw new ValidationError('accountNumber is invalid');
  }
  return {
    bankNameEncrypted: encryptBankAccount(bankName),
    bankAccountEncrypted: encryptBankAccount(digits),
    bankAccountLast4: digits.slice(-4),
  };
}

/**
 * Solo se puede pedir devolución por solicitud cuando ya no aplica la cancelación
 * (fuera de la ventana de tolerancia) o cuando la cita ya ocurrió/perdió.
 * Dentro de la ventana con la cita futura, el único camino es cancelar.
 */
export function canRequestRefund(input: {
  startTime: string;
  status: AppointmentStatus;
  paymentStatus: PaymentStatus;
  cancellationToleranceHours: number;
  now?: string;
}): boolean {
  if (input.paymentStatus !== 'approved') return false;
  if (input.status === 'cancelled' || input.status === 'needs_reassignment') return false;
  if (['no_show', 'expired', 'completed'].includes(input.status)) return true;

  const remaining = new Date(input.startTime).getTime() - new Date(input.now ?? Date.now()).getTime();
  return remaining < input.cancellationToleranceHours * 3_600_000;
}
