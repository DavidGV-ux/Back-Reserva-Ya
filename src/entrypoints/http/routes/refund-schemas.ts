import { z } from 'zod';

const DATA_URL = /^data:(application\/pdf|image\/png|image\/jpeg);base64,[A-Za-z0-9+/]+={0,2}$/;

export const refundEvidenceSchema = z.object({
  name: z.string().min(1).max(120),
  contentType: z.string(),
  dataUrl: z.string().min(1).max(3_000_000).regex(DATA_URL),
});

export const refundBankSchema = z.object({
  bankName: z.string().trim().min(2).max(80),
  accountNumber: z.string().trim().regex(/^[\d\s-]{4,30}$/),
});

const destinationSchema = z.enum(['original', 'bank']).default('original');

export const cancelWithRefundSchema = z.object({
  reason: z.string().trim().max(500).optional(),
  destination: destinationSchema,
  bank: refundBankSchema.optional(),
});

export const studyRefundSchema = z.object({
  message: z.string().trim().min(20).max(2000),
  evidence: z.array(refundEvidenceSchema).max(5).optional(),
  destination: destinationSchema,
  bank: refundBankSchema.optional(),
});

export const ownerRefundResponseSchema = z.object({
  message: z.string().trim().min(1).max(2000),
  evidence: z.array(refundEvidenceSchema).max(5).optional(),
});

export const adminRefundDecisionSchema = z.object({
  approve: z.boolean(),
  note: z.string().trim().max(1000).optional(),
});
