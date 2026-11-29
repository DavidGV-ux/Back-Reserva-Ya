import { describe, expect, it } from 'vitest';
import { appointmentToDomain } from '../../src/infrastructure/persist/mongo/mappers/mappers';

const baseDoc = {
  _id: 'appt-1',
  tenant_id: 't-1',
  professional_id: 'prof-1',
  service_id: 'svc-1',
  service_snapshot: { name: 'Visita a domicilio', price: 100000, duration_minutes: 60 },
  commission_rate_snapshot: 0.05,
  plan_code_snapshot: 'plan-1',
  client_info: { name: 'Ana', habeas_data_accepted_at: new Date('2026-01-01T00:00:00Z') },
  start_time: new Date('2026-12-01T10:00:00Z'),
  end_time: new Date('2026-12-01T11:00:00Z'),
  status: 'confirmed',
  payment_status: 'approved',
  needs_reassignment: false,
  version: 1,
};

describe('detalles opcionales de la cita', () => {
  it('conserva las notas guardadas al mapear de Mongo', () => {
    expect(appointmentToDomain({ ...baseDoc, notes: 'Carrera 10 # 20-30' }).notes).toBe(
      'Carrera 10 # 20-30',
    );
  });

  it('devuelve undefined para citas antiguas sin notas', () => {
    expect(appointmentToDomain(baseDoc).notes).toBeUndefined();
  });
});
