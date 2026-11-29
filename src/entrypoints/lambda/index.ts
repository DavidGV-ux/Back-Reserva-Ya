import serverless from 'serverless-http';
import { bootServices } from '../../config/runtime';

let cachedHandler: ReturnType<typeof serverless> | null = null;

async function getHandler() {
  if (!cachedHandler) {
    const boot = await bootServices();
    const { buildApp } = await import('../http/server');
    cachedHandler = serverless(await buildApp(boot));
  }
  return cachedHandler;
}

export async function lambdaHandler(event: unknown, context: unknown): Promise<unknown> {
  const handler = await getHandler();
  return handler(event as object, context as object);
}
