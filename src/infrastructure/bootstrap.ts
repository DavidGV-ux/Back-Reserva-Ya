import { env } from '../config/env';
import { connectMongo, disconnectMongo, getDb } from './persist/mongo/connection';
import { createRepos } from './persist/mongo/repositories/repo-factory';
import { MongoUnitOfWork } from './persist/mongo/unit-of-work';
import { ensureExtraIndexes } from './persist/mongo/repositories/base';
import { KeycloakVerifier } from './auth/keycloak';
import { KeycloakAdminGateway } from './auth/keycloak-admin';
import { buildPaymentGateway } from './integrations/payments/factory';
import { buildNotificationGateway } from './integrations/notifications/factory';
import { AppServices } from '../application/container';
import { identityRealm } from '../config/env';

export interface BootContext {
  services: AppServices;
  verifier: KeycloakVerifier;
  shutdown: () => Promise<void>;
}

export async function bootstrap(): Promise<BootContext> {
  const { client, db } = await connectMongo(env.mongodbUri);
  await ensureExtraIndexes(db);

  const repos = createRepos(db);
  const uow = new MongoUnitOfWork(client, db);
  const verifier = new KeycloakVerifier(env.oidcIssuer, env.oidcClientId);

  const services = new AppServices({
    repos,
    uow,
    paymentGateway: buildPaymentGateway(),
    notificationGateway: buildNotificationGateway(),
    identity: new KeycloakAdminGateway({
      baseUrl: env.oidcAdminBaseUrl,
      realm: identityRealm,
      clientId: env.oidcAdminClientId,
      clientSecret: env.oidcAdminClientSecret,
      verifyClientId: env.oidcClientId,
    }),
    settings: {
      frontBaseUrl: env.frontBaseUrl,
      paymentSessionSecret: env.paymentSessionSecret,
    },
  });

  return {
    services,
    verifier,
    shutdown: async () => {
      await disconnectMongo();
    },
  };
}

export { getDb };