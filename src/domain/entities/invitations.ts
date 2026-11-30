/** Invitación pendiente para que un usuario ya registrado trabaje en un negocio. */
export interface ProfessionalInvitation {
  id: string;
  tenantId: string;
  businessName: string;
  keycloakUserId: string;
  email: string;
  name: string;
  title?: string;
  serviceIds: string[];
  weeklySchedule?: Record<string, Array<{ start: string; end: string }>>;
  status: 'pending' | 'accepted' | 'rejected';
  createdAt: string;
  respondedAt?: string;
}
