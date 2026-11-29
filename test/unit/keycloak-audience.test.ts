import { describe, expect, it } from 'vitest';
import { tokenHasAudience } from '../../src/infrastructure/auth/keycloak';

describe('verificación de cliente Keycloak', () => {
  it('acepta el client id en aud o en azp', () => {
    expect(tokenHasAudience({ aud: 'reserwaya-web' }, 'reserwaya-web')).toBe(true);
    expect(tokenHasAudience({ aud: ['account'] }, 'reserwaya-web')).toBe(false);
    expect(tokenHasAudience({ aud: ['account'], azp: 'reserwaya-web' }, 'reserwaya-web')).toBe(true);
    expect(tokenHasAudience({ aud: 'otro-cliente', azp: 'otro-cliente' }, 'reserwaya-web')).toBe(false);
  });
});
