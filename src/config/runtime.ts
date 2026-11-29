import { loadSecrets } from './secrets';

/** Las importaciones de infraestructura leen `env`, así que deben esperar a las secretos. */
export async function bootServices() {
  await loadSecrets();
  const { bootstrap } = await import('../infrastructure/bootstrap');
  return bootstrap();
}
