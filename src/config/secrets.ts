import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';

let loaded = false;

/** Carga las credenciales de Secrets Manager antes de que se lea `env`. */
export async function loadSecrets(): Promise<void> {
  const arn = process.env.SECRETS_MANAGER_SECRET_ARN;
  if (!arn || loaded) return;

  const secret = await new SecretsManagerClient({}).send(
    new GetSecretValueCommand({ SecretId: arn }),
  );
  if (!secret.SecretString) throw new Error('Secrets Manager secret has no string value');

  const values = JSON.parse(secret.SecretString) as Record<string, unknown>;
  for (const [key, value] of Object.entries(values)) {
    if (typeof value === 'string' && process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
  loaded = true;
}
