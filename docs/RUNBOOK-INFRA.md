# Runbook de operaciones — ReservaYa

Responsable: Ginna Plazas (I4 · Infraestructura/DevOps).
Última verificación: 2026-11-29.

Cuenta AWS: `863741480111` (us-east-1). Repositorio Back fuente de verdad: `DavidGV-ux/Back-Reserva-Ya`.

## 1. Despliegue

### Back

```bash
cd <repo Back>
npm ci
npm run build:lambda
npx serverless deploy --stage prod
```

El stack `reserwaya-back-prod` publica la API en `https://qa0x18nga6.execute-api.us-east-1.amazonaws.com`.
Verificación mínima después de desplegar:

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://qa0x18nga6.execute-api.us-east-1.amazonaws.com/api/public/tenants/cafe-cloud
```

### Front

```bash
cd Codigo/Front
./deploy/deploy.sh
```

Después de un deploy del Front, invalidar la distribución `E3CDGO3OGGPJ3R` con `/*`.
No desplegar nunca `Codigo/IA whatsapp`.

## 2. Rollback

```bash
npx serverless deploy list
npx serverless rollback --timestamp <timestamp>
```

El rollback revierte código y configuración, **no datos**. Para recuperar información, usar la sección 3.

## 3. Backups y restauración

- Job: Lambda `reserwaya-back-prod-export-backup-r2`, disparo diario `cron(0 2 * * ? *)` (02:00 UTC).
- Origen: todas las colecciones de Mongo; BSON comprimido en `backup-YYYY-MM-DD.bin`, bucket R2 `reservaya-backups`.
- Retención: 30 días (`BACKUP_RETENTION_DAYS`).
- Restauración: descargar el objeto, usar `parseBackupBuffer()` de `src/infrastructure/backup/restore-backup.ts` e insertar los documentos en la base destino.

**Estado actual:** el código y el cron están desplegados, pero las variables `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID` y `R2_SECRET_ACCESS_KEY` están vacías. El job falla con `Faltan variables de entorno de R2`. No hay backup real hasta cargarlas en Secrets Manager.

## 4. Credenciales y secretos

- Todas las variables de producción viven en el secreto `reserwaya/prod/env` de AWS Secrets Manager.
- `.env` local solo conserva `SECRETS_MANAGER_SECRET_ARN` para desplegar; está ignorado por Git.
- La Lambda tiene únicamente `NODE_ENV`, `BINARY_CONTENT_TYPES` y `SECRETS_MANAGER_SECRET_ARN`; su rol lee el secreto con `secretsmanager:GetSecretValue` limitado a ese ARN.
- Las credenciales se cargan en frío (`src/config/secrets.ts`); para aplicar una rotación, actualizar el secreto y provocar un cold start o redesplegar.
- `.github/workflows/ci.yml` ejecuta gitleaks con historial completo. No se reescribe el historial de Git; los artefactos `.serverless/` y `*.env` están ignorados.

## 5. Monitoreo y alertas

- Tema SNS: `arn:aws:sns:us-east-1:863741480111:reserwaya-back-prod-alerts` (suscriptor: ginaplazasgutierrez@gmail.com, pendiente de confirmación del correo).
- Dashboard: `reserwaya-back-prod`.
- Alarmas: `reserwaya-back-prod-api-5xx`, `-api-errors`, `-api-duration`, `-api-throttles`, `reserwaya-back-prod-backup-errors`.
- Logs: `/aws/lambda/reserwaya-back-prod-api` y `/aws/lambda/reserwaya-back-prod-export-backup-r2`.

Ante una alerta: revisar el dashboard, luego los logs de la Lambda correspondiente, aplicar rollback si coincide con un deploy reciente y avisar al equipo.

## 6. Problemas conocidos

- **Logo roto en la home:** `serverless-http` debe enviar WebP como base64; `BINARY_CONTENT_TYPES: 'image/*'` está en `serverless.yml` y en la Lambda. Si se pierde, los bytes se corrompen con `U+FFFD`.
- **Suite del Back sin Mongo local:** las pruebas usan `mongodb-memory-server` (`test/helpers/mongo.ts`); no hace falta Docker ni el servicio `mongodb` en CI.
- **CI del Front:** `npm ci --legacy-peer-deps` por el conflicto entre `@angular/animations@20` y `@angular/common@21` del lockfile actual.
- **Login 401:** el interceptor refresca una vez y reenvía; solo cierra sesión si el refresh falla.

+++ Evidencia

- PR Back #30: respuesta binaria del logo.
- PR Back #31: secretos en Secrets Manager, CI sin Mongo local y scan-secrets.
- PR root #27: logo ampliado en "Nuestra identidad", CI del Front y scan-secrets.
- Alarmas y dashboard creados el 2026-11-29 en la cuenta `863741480111`.
+++
