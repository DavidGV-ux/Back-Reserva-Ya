import { timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import { AppServices } from '../../../application/container';
import { ForbiddenError, ValidationError } from '../../../shared/errors';
import { asyncRoute } from '../middleware/errors';
import { KeycloakVerifier } from '../../../infrastructure/auth/keycloak';
import { param } from './params';
import { z } from 'zod';

/**
 * Endpoints internos para el servicio de WhatsApp independiente.
 * Protegidos con WHATSAPP_BOT_SECRET (obligatorio: fail-closed si falta).
 */
export function whatsappRouter(services: AppServices, verifier: KeycloakVerifier): Router {
  const router = Router();

  router.get(
    '/lookup',
    asyncRoute(async (req, res) => {
      assertWhatsappBotSecret(req.headers);
      if (typeof req.query.phone !== 'string' || !req.query.phone) {
        throw new ValidationError('phone query param is required');
      }
      const identity = await services.whatsapp.resolveByPhone(req.query.phone);
      res.json(identity);
    }),
  );

  // Historial para el bot: el cliente no tiene sesión en WhatsApp, así que la
  // identidad se valida con el secreto interno y el teléfono de la conversación.
  router.get(
    '/appointments',
    asyncRoute(async (req, res) => {
      assertWhatsappBotSecret(req.headers);
      if (typeof req.query.phone !== 'string' || !req.query.phone) {
        throw new ValidationError('phone query param is required');
      }
      const tenantId = typeof req.query.tenantId === 'string' ? req.query.tenantId : undefined;
      const appointments = await services.history.historyByClient({ tenantId, phone: req.query.phone });
      res.json(appointments);
    }),
  );

  const botCancelSchema = z.object({
    phone: z.string().min(1),
    reason: z.string().trim().max(500).optional(),
  });

  // Misma regla que la plataforma: dentro de la ventana cancela, libera el slot,
  // solicita la devolución al método original y notifica. Fuera de ventana el
  // bot no cancela: la devolución "con estudio" se pide desde la plataforma.
  router.post(
    '/appointments/:appointmentId/cancel',
    asyncRoute(async (req, res) => {
      assertWhatsappBotSecret(req.headers);
      const parsed = botCancelSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        throw new ValidationError('invalid bot cancellation payload', { issues: parsed.error.issues });
      }
      if (typeof req.query.tenantId !== 'string' || !req.query.tenantId) {
        throw new ValidationError('tenantId query param is required');
      }
      const tenantId = req.query.tenantId;
      const appointmentId = param(req, 'appointmentId');
      const identity = await services.whatsapp.resolveByPhone(parsed.data.phone);
      if (identity.role !== 'client') {
        throw new ForbiddenError('phone does not belong to a client');
      }
      const history = await services.history.historyByClient({ tenantId, phone: parsed.data.phone });
      const owned = history.find((a) => a.id === appointmentId);
      if (!owned) {
        throw new ForbiddenError('appointment does not belong to the caller');
      }
      const cancelled = await services.booking.cancelAppointment({
        tenantId,
        appointmentId,
        requestedBy: 'client',
        reason: parsed.data.reason,
        destination: 'original',
        requireRefundEligible: true,
        clientPhone: parsed.data.phone,
        actor: owned.clientInfo?.clientId ?? parsed.data.phone,
      });
      res.json(cancelled);
    }),
  );

  // RF-4.4: Resolver tenant activo por phone_number_id de Meta (404 si no existe)
  router.get(
    '/tenant',
    asyncRoute(async (req, res) => {
      assertWhatsappBotSecret(req.headers);
      if (typeof req.query.phoneNumberId !== 'string' || !req.query.phoneNumberId.trim()) {
        throw new ValidationError('phoneNumberId query param is required');
      }
      const tenant = await services.whatsapp.resolveTenantByPhoneNumberId(req.query.phoneNumberId);
      if (!tenant) {
        res.status(404).json({ error: { code: 'TENANT_NOT_FOUND', message: 'No active tenant associated with this WhatsApp phone_number_id' } });
        return;
      }
      res.json(tenant);
    }),
  );

  // Verificación de código por WhatsApp (llamada desde el webhook del bot).
  // Valida el código contra pending_registrations y, si es válido, crea el
  // usuario en Keycloak + user_profiles (registro completado).
  const verifyCodeByPhoneSchema = z
    .object({
      phone: z.string().min(1),
      code: z.string().regex(/^\d{6}$/).optional(),
      verificationToken: z.string().regex(/^RY-[0-9a-f]{12}$/i).optional(),
    })
    .refine((v) => Boolean(v.code || v.verificationToken), {
      message: 'code or verificationToken is required',
    });

  router.post(
    '/verify-code',
    asyncRoute(async (req, res) => {
      assertWhatsappBotSecret(req.headers);
      const parsed = verifyCodeByPhoneSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        throw new ValidationError('invalid verification payload', {
          issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        });
      }

      const verified = parsed.data.verificationToken
        ? await services.profile.verifyVerificationTokenByPhone({
            phone: parsed.data.phone,
            token: parsed.data.verificationToken,
          })
        : await services.profile.verifyPendingByPhone({
            phone: parsed.data.phone,
            code: parsed.data.code ?? '',
          });
      const { id } = verified;
      // El pending de un usuario autenticado solo cambia su perfil; el registro
      // completo crea el usuario en Keycloak desde cero.
      const pending = await services.profile.getPendingById(id);

      let keycloakUserId: string;
      if (pending?.keycloakUserId) {
        ({ keycloakUserId } = await services.profile.completePhoneChange(id, pending.keycloakUserId));
      } else {
        ({ keycloakUserId } = await services.profile.completeRegistration({
          id,
          identity: {
            createUser: (input) => services.identity.createUser(input),
          },
        }));
      }

      res.json({ ok: true, keycloakUserId });
    }),
  );

  return router;
}

export function assertWhatsappBotSecret(reqHeaders: Record<string, string | string[] | undefined>): void {
  const secret = process.env.WHATSAPP_BOT_SECRET;
  const header = reqHeaders['x-whatsapp-secret'];
  const auth = reqHeaders['authorization'];
  const sent =
    (typeof header === 'string' ? header : undefined) ??
    (typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7) : undefined);
  const a = Buffer.from(sent ?? '');
  const b = Buffer.from(secret ?? '');
  if (!secret || a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new ForbiddenError('invalid whatsapp bot secret');
  }
}

export default whatsappRouter;