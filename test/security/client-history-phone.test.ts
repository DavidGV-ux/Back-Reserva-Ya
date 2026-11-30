import { describe, expect, it, vi } from 'vitest';
import { HistoryUseCases } from '../../src/application/usecases/dashboard/history.usecases';

function usecase(profile: unknown) {
  const findByKeycloakUserId = vi.fn().mockResolvedValue(profile);
  const findHistoryByClient = vi.fn().mockResolvedValue([]);
  const uc = new HistoryUseCases({
    tenants: {} as never,
    appointments: { findHistoryByClient } as never,
    userProfiles: { findByKeycloakUserId } as never,
  });
  return { uc, findByKeycloakUserId, findHistoryByClient };
}

describe('historial del cliente autenticado', () => {
  it('incluye las citas de WhatsApp ligadas al teléfono verificado', async () => {
    const { uc, findHistoryByClient } = usecase({
      keycloakUserId: 'kc-1',
      phone: '+573001180584',
      phoneVerified: true,
    });

    await uc.historyForAuthenticatedClient({ clientId: 'kc-1' });

    expect(findHistoryByClient).toHaveBeenCalledWith(
      expect.objectContaining({ clientId: 'kc-1', phone: '+573001180584' }),
    );
  });

  it('no usa el teléfono de un perfil aún no verificado', async () => {
    const { uc, findHistoryByClient } = usecase({
      keycloakUserId: 'kc-1',
      phone: '+573001180584',
      phoneVerified: false,
    });

    await uc.historyForAuthenticatedClient({ clientId: 'kc-1' });

    expect(findHistoryByClient).toHaveBeenCalledWith(
      expect.objectContaining({ clientId: 'kc-1', phone: undefined }),
    );
  });
});
