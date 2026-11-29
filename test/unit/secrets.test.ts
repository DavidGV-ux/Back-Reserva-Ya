import { describe, expect, it, vi } from 'vitest';

const { send } = vi.hoisted(() => ({ send: vi.fn() }));

vi.mock('@aws-sdk/client-secrets-manager', () => ({
  SecretsManagerClient: class {
    send = send;
  },
  GetSecretValueCommand: class {},
}));

import { loadSecrets } from '../../src/config/secrets';

describe('loadSecrets', () => {
  it('inyecta secretos sin sobrescribir variables locales', async () => {
    send.mockResolvedValue({
      SecretString: JSON.stringify({ RESERWAYA_SECRET_TEST: 'remoto', RESERWAYA_LOCAL_TEST: 'local-remoto' }),
    });
    process.env.SECRETS_MANAGER_SECRET_ARN = 'arn:aws:secretsmanager:us-east-1:1:secret:test';
    process.env.RESERWAYA_LOCAL_TEST = 'local';

    await loadSecrets();

    expect(process.env.RESERWAYA_SECRET_TEST).toBe('remoto');
    expect(process.env.RESERWAYA_LOCAL_TEST).toBe('local');

    delete process.env.SECRETS_MANAGER_SECRET_ARN;
    delete process.env.RESERWAYA_SECRET_TEST;
    delete process.env.RESERWAYA_LOCAL_TEST;
  });
});
