import { describe, expect, it, vi } from 'vitest';
import {
  canRequestRefund,
  encryptRefundBank,
  normalizeRefundEvidence,
  REFUND_EVIDENCE_LIMITS,
} from '../../src/domain/rules/refund-rules';
import { decryptBankAccount } from '../../src/shared/crypto';
import { RefundCasesUseCases } from '../../src/application/usecases/refunds/refund-cases.usecases';
import { Appointment, RefundCase, Tenant } from '../../src/domain/entities';

const png = (size = 1024) => ({
  name: 'prueba.png',
  contentType: 'image/png',
  dataUrl: `data:image/png;base64,${Buffer.alloc(size).toString('base64')}`,
});

const hoursFromNow = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();

const appointment = (startHours: number, overrides: Partial<Appointment> = {}): Appointment => ({
  id: 'a1',
  tenantId: 't1',
  professionalId: 'p1',
  serviceId: 's1',
  serviceSnapshot: { serviceId: 's1', name: 'Corte', price: 100000, currency: 'COP', durationMinutes: 60 },
  commissionRateSnapshot: 0,
  planIdSnapshot: 'plan1',
  source: 'web',
  clientInfo: { clientId: 'c1', name: 'Ana', email: 'ana@example.com', habeasDataAcceptedAt: '' },
  startTime: hoursFromNow(startHours),
  endTime: hoursFromNow(startHours + 1),
  status: 'confirmed',
  paymentStatus: 'approved',
  paidAmount: 100000,
  needsReassignment: false,
  version: 1,
  ...overrides,
});

const tenant = {
  id: 't1',
  tenantId: 't1',
  settings: { cancellationToleranceHours: 24, advancePaymentPercentage: 100 },
  currency: 'COP',
} as unknown as Tenant;

const baseCase: RefundCase = {
  id: 'case1',
  tenantId: 'tenant1',
  appointmentId: 'appointment1',
  category: 'study',
  status: 'pending',
  amount: 50000,
  currency: 'COP',
  evidence: [],
  destination: 'bank',
  bankNameEncrypted: 'iv:tag:cipher',
  bankAccountEncrypted: 'iv:tag:cipher',
  bankAccountLast4: '7890',
  client: { name: 'Ana', email: 'ana@example.com' },
  serviceName: 'Corte',
  startTime: '2026-11-20T10:00:00.000Z',
  createdAt: '2026-11-19T10:00:00.000Z',
  version: 1,
};

function build(
  a: Appointment = appointment(2),
  cases: RefundCase[] = [],
  refund = vi.fn(async () => ({ providerTransactionId: 'refund-1' })),
) {
  const created: RefundCase[] = [...cases];
  const refundCases = {
    findByAppointment: async () => created.filter((c) => c.appointmentId === a.id),
    listByTenant: async () => created,
    create: async (c: RefundCase) => {
      created.push(c);
      return c;
    },
    findById: async (_tenantId: string, id: string) => created.find((c) => c.id === id) ?? null,
    update: async (_tenantId: string, id: string, _version: number, patch: Partial<RefundCase>) => {
      const found = created.find((c) => c.id === id)!;
      const updated = { ...found, ...patch };
      created[created.indexOf(found)] = updated;
      return updated;
    },
  };
  const gateway = { createRefund: refund, name: 'mock' };
  const uow = { withTransaction: async (fn: (tx: unknown) => unknown) => fn({ paymentTransactions: { create: vi.fn() } }) };
  const usecases = new RefundCasesUseCases(
    {
      refundCases: refundCases as never,
      appointments: { findById: async () => a } as never,
      tenants: { findById: async () => tenant } as never,
      paymentTransactions: { findByInternalReference: async () => null } as never,
    },
    uow as never,
    gateway as never,
  );
  return { usecases, created, refund, refundCases };
}

const bank = { bankName: 'Bancolombia', accountNumber: '123 456 7890' };

describe('reglas de casos de devolución', () => {
  it('acepta hasta 5 evidencias y rechaza el exceso', () => {
    expect(normalizeRefundEvidence(Array.from({ length: 5 }, () => png()), 'client', '')).toHaveLength(5);
    expect(() => normalizeRefundEvidence(Array.from({ length: 6 }, () => png()), 'client', '')).toThrow(
      /too many evidence files/,
    );
  });

  it('rechaza archivos de más de 2 MB y lotes de más de 8 MB', () => {
    const big = png(REFUND_EVIDENCE_LIMITS.maxBytesPerFile + 1);
    expect(() => normalizeRefundEvidence([big], 'client', '')).toThrow(/2 MB/);
    const total = Array.from({ length: 5 }, () => png(2 * 1024 * 1024));
    expect(() => normalizeRefundEvidence(total, 'client', '')).toThrow(/8 MB/);
  });

  it('cifra banco y cuenta y expone solo los últimos 4 dígitos al negocio', async () => {
    const encrypted = encryptRefundBank(bank);
    expect(encrypted?.bankNameEncrypted).not.toContain('Bancolombia');
    expect(encrypted?.bankAccountEncrypted).not.toContain('1234567890');
    expect(encrypted?.bankAccountLast4).toBe('7890');
    expect(decryptBankAccount(encrypted!.bankAccountEncrypted!)).toBe('1234567890');

    const { usecases } = build(appointment(2), [baseCase]);
    const [dto] = await usecases.listForOwner('tenant1');
    expect(dto.bankAccountLast4).toBe('7890');
    expect(dto).not.toHaveProperty('bank');
    expect(JSON.stringify(dto)).not.toContain('bankAccountEncrypted');
  });

  it('solo permite pedir devolución fuera de la ventana de cancelación o si la cita ya pasó', () => {
    const input = {
      status: 'confirmed' as const,
      paymentStatus: 'approved' as const,
      cancellationToleranceHours: 24,
    };
    expect(canRequestRefund({ ...input, startTime: hoursFromNow(48) })).toBe(false);
    expect(canRequestRefund({ ...input, startTime: hoursFromNow(2) })).toBe(true);
    expect(canRequestRefund({ ...input, startTime: hoursFromNow(-1) })).toBe(true);
    expect(canRequestRefund({
      ...input,
      startTime: hoursFromNow(48),
      status: 'no_show',
    })).toBe(true);
    expect(canRequestRefund({
      ...input,
      startTime: hoursFromNow(2),
      paymentStatus: 'pending',
    })).toBe(false);
  });

  it('rechaza por API un estudio dentro de la ventana aunque el front esté mal', async () => {
    const { usecases, created } = build(appointment(48));
    await expect(
      usecases.createStudyCase({
        tenantId: 't1',
        appointmentId: 'a1',
        clientId: 'c1',
        message: 'El servicio no se prestó como se acordó en la reserva.',
        destination: 'bank',
        bank,
      }),
    ).rejects.toMatchObject({ code: 'REFUND_NOT_ELIGIBLE' });
    expect(created).toHaveLength(0);
  });

  it('acepta estudio fuera de ventana y guarda la cuenta cifrada solo si se elige otra cuenta', async () => {
    const { usecases, created } = build();
    const dto = await usecases.createStudyCase({
      tenantId: 't1',
      appointmentId: 'a1',
      clientId: 'c1',
      message: 'El servicio no se prestó como se acordó en la reserva.',
      destination: 'bank',
      bank,
    });
    expect(dto.destination).toBe('bank');
    expect(dto.bankAccountLast4).toBe('7890');
    expect(created[0]!.bankAccountEncrypted).not.toContain('1234567890');

    const { usecases: other, created: otherCases } = build();
    const original = await other.createStudyCase({
      tenantId: 't1',
      appointmentId: 'a1',
      clientId: 'c1',
      message: 'El servicio no se prestó como se acordó en la reserva.',
      destination: 'original',
    });
    expect(original.destination).toBe('original');
    expect(otherCases[0]!.bankAccountEncrypted).toBeUndefined();
  });

  it('la aprobación a cuenta nueva no llama a la pasarela; al método original sí', async () => {
    const { usecases, refund } = build(appointment(2), [{ ...baseCase, id: 'c1', tenantId: 't1', appointmentId: 'a1' }]);
    const manual = await usecases.decideAsAdmin({
      tenantId: 't1', caseId: 'c1', approve: true, actor: 'admin',
    });
    expect(manual.status).toBe('refunded');
    expect(refund).not.toHaveBeenCalled();

    const { usecases: other, refund: gatewayRefund } = build(appointment(2), [
      { ...baseCase, id: 'c2', tenantId: 't1', appointmentId: 'a1', destination: 'original' },
    ]);
    const automatic = await other.decideAsAdmin({
      tenantId: 't1', caseId: 'c2', approve: true, actor: 'admin',
    });
    expect(automatic.status).toBe('refunded');
    expect(gatewayRefund).toHaveBeenCalledOnce();
  });
});
