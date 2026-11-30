import { afterEach, describe, expect, it, vi } from 'vitest';
import { KeycloakAdminGateway } from '../../src/infrastructure/auth/keycloak-admin';

const gateway = () =>
  new KeycloakAdminGateway({
    baseUrl: 'https://kc.example',
    realm: 'reserwaya',
    clientId: 'admin',
    clientSecret: 'secret',
  });

const stubFetch = (errorMessage: string) => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).includes('/protocol/openid-connect/token')) {
        return new Response(JSON.stringify({ access_token: 'token', expires_in: 300 }), {
          status: 200,
        });
      }
      if (init?.method === 'GET') {
        return new Response(JSON.stringify({ id: 'kc-1' }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'invalid_user_credentials', errorMessage }), {
        status: 400,
      });
    }),
  );
};

describe('rechazo de clave nueva por Keycloak', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('identifica una clave ya usada', async () => {
    stubFetch('Invalid password: password is in history of old passwords');
    await expect(gateway().resetPassword('kc-1', 'Clave123!')).rejects.toMatchObject({
      code: 'PASSWORD_REUSED',
    });
  });

  it('identifica una clave que no cumple la política', async () => {
    stubFetch('Invalid password: minimum length 8');
    await expect(gateway().resetPassword('kc-1', 'Clave123!')).rejects.toMatchObject({
      code: 'PASSWORD_REJECTED',
    });
  });
});
