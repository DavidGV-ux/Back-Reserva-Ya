import { describe, expect, it } from 'vitest';
import { resolveBookingPolicy } from '../../src/domain/rules/booking-capacity';
import { Tenant } from '../../src/domain/entities';

function tenant(category: Tenant['category'], settings: Partial<Tenant['settings']> = {}): Tenant {
  return {
    id: 't1',
    tenantId: 't1',
    slug: 't1',
    planId: 'basico',
    name: 'Negocio',
    tagline: '',
    description: '',
    timezone: 'America/Bogota',
    currency: 'COP',
    category,
    settings: {
      defaultLanguage: 'es',
      activeLanguages: ['es'],
      slotGranularityMinutes: 15,
      cancellationToleranceHours: 24,
      paymentTimeoutMinutes: 15,
      advancePaymentPercentage: 30,
      preferredNotificationChannel: 'whatsapp',
      reminderHours: 24,
      ...settings,
    },
    bookingStatus: 'active',
    version: 1,
  };
}

describe('resolveBookingPolicy', () => {
  it('reserva una sola cita por profesional y franja en cualquier categoría', () => {
    for (const category of ['bars_cafes', 'food', 'beauty', 'health', 'home'] as const) {
      expect(resolveBookingPolicy(tenant(category))).toEqual({
        mode: 'exclusive',
        capacityPerSlot: 1,
      });
    }
  });

  it('ignora bookingMode y aforo configurados porque un horario nunca se comparte', () => {
    expect(
      resolveBookingPolicy(
        tenant('bars_cafes', { bookingMode: 'capacity', capacityPerSlot: 20 }),
      ),
    ).toEqual({ mode: 'exclusive', capacityPerSlot: 1 });
    expect(
      resolveBookingPolicy(tenant('beauty', { bookingMode: 'capacity', capacityPerSlot: 4 })),
    ).toEqual({ mode: 'exclusive', capacityPerSlot: 1 });
  });
});
