![CI](https://github.com/DavidGV-ux/Back-Reserva-Ya/actions/workflows/ci.yml/badge.svg)

# ReservaYa – Back

API de ReservaYa (Node.js + TypeScript + Express + MongoDB + Keycloak) con arquitectura hexagonal.

## Integración continua
Cada push y Pull Request hacia `main` ejecuta el workflow `.github/workflows/ci.yml`:
instala dependencias, verifica tipos (`npm run typecheck`), corre las pruebas (`npm test`)
y busca secretos versionados con gitleaks. Las pruebas usan `mongodb-memory-server`,
así que no hace falta un MongoDB local.

## Comandos
- `npm install` – instalar dependencias
- `npm run typecheck` – verificar tipos
- `npm test` – correr pruebas

## Operaciones
El [runbook de infraestructura](docs/RUNBOOK-INFRA.md) documenta despliegue, rollback,
backups, credenciales, monitoreo y troubleshooting.
