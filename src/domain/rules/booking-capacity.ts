import { Tenant } from '../entities';

export type BookingMode = 'exclusive' | 'capacity';

export interface BookingPolicy {
  mode: BookingMode;
  capacityPerSlot: number;
}

/**
 * Un profesional atiende una sola cita por franja, sin importar la categoría
 * del negocio. Las configuraciones heredadas de `bookingMode`/`capacityPerSlot`
 * se ignoran: permitir varias reservas simultáneas deja huecos cruzados.
 */
export function resolveBookingPolicy(
  _tenant: Pick<Tenant, 'category'> & { settings?: Partial<Tenant['settings']> },
): BookingPolicy {
  return { mode: 'exclusive', capacityPerSlot: 1 };
}
