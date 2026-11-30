import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express, { Router } from 'express';
import request from 'supertest';
import { whatsappRouter } from '../../src/entrypoints/http/routes/whatsapp.routes';
import { publicRouter } from '../../src/entrypoints/http/routes/public.routes';
import { errorHandler, notFoundHandler } from '../../src/entrypoints/http/middleware/errors';
import type { AppServices } from '../../src/application/container';
import type { KeycloakVerifier } from '../../src/infrastructure/auth/keycloak';
import type { Appointment, Tenant } from '../../src/domain/entities';
import { BookingUseCases } from '../../src/application/usecases/booking/booking.usecases';

const TENANT_ID = 't-wa-cancel';
const APPOINTMENT_ID = 'appt-wa-cancel';
const PHONE = '+573001112233';

function appointment(startTime: string): Appointment {
  return {
    id: APPOINTMENT_ID,
    tenantId: TENANT_ID,
    professionalId: 'p1',
    serviceId: 's1',
    serviceSnapshot: {
      serviceId: 's1',
      name: 'Corte',
      price: 50000,
      currency: 'COP',
      durationMinutes: 30,
    },
    commissionRateSnapshot: 0,
    planIdSnapshot: 'plan-1',
    source: 'whatsapp',
    clientInfo: {
      name: 'Ana',
      phone: PHONE,
      habeasDataAcceptedAt: '2026-01-01T00:00:00.000Z',
    },
    startTime,
    endTime: new Date(new Date(startTime).getTime() + 30 * 60_000).toISOString(),
    status: 'confirmed',
    paymentStatus: 'approved',
    needsReassignment: false,
    version: 1,
  } as Appointment;
}

function tenant(): Tenant {
  return {
    tenantId: TENANT_ID,
    currency: 'COP',
    settings: { advancePaymentPercentage: 100, cancellationToleranceHours: 24 },
  } as unknown as Tenant;
}

function mocks(appt: Appointment) {
  const cancelAppointment = vi.fn().mockResolvedValue(appt);
  const services = {
    whatsapp: { resolveByPhone: vi.fn().mockResolvedValue({ role: 'client', phone: PHONE }) },
    history: { historyByClient: vi.fn().mockResolvedValue([appt]) },
    booking: { cancelAppointment },
  } as unknown as AppServices;
  return { cancelAppointment, services };
}

function appFor(router: Router) {
  const app = express();
  app.use(express.json());
  app.use('/api/public/whatsapp', router);
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}

let savedSecret: string | undefined;

beforeEach(() => {
  savedSecret = process.env.WHATSAPP_BOT_SECRET;
  process.env.WHATSAPP_BOT_SECRET = 'bot-secret';
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  if (savedSecret === undefined) delete process.env.WHATSAPP_BOT_SECRET;
  else process.env.WHATSAPP_BOT_SECRET = savedSecret;
  vi.restoreAllMocks();
});

describe('RY-WHATSAPP-CANCEL', () => {
  it('exige el secreto del bot para consultar el historial', async () => {
    const m = mocks(appointment(new Date(Date.now() + 48 * 3600_000).toISOString()));
    const app = appFor(whatsappRouter(m.services, {} as KeycloakVerifier));

    const res = await request(app).get('/api/public/whatsapp/appointments').query({ phone: PHONE });

    expect(res.status).toBe(403);
  });

  it('devuelve el historial de la conversación autenticada', async () => {
    const appt = appointment(new Date(Date.now() + 48 * 3600_000).toISOString());
    const m = mocks(appt);
    const app = appFor(whatsappRouter(m.services, {} as KeycloakVerifier));

    const res = await request(app)
      .get('/api/public/whatsapp/appointments')
      .query({ phone: PHONE, tenantId: TENANT_ID })
      .set('x-whatsapp-secret', 'bot-secret');

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(m.services.history.historyByClient).toHaveBeenCalledWith({ tenantId: TENANT_ID, phone: PHONE });
  });

  it('cancela con devolución al método original y exige elegibilidad de ventana', async () => {
    const appt = appointment(new Date(Date.now() + 48 * 3600_000).toISOString());
    const m = mocks(appt);
    const app = appFor(whatsappRouter(m.services, {} as KeycloakVerifier));

    const res = await request(app)
      .post(`/api/public/whatsapp/appointments/${APPOINTMENT_ID}/cancel`)
      .query({ tenantId: TENANT_ID })
      .set('x-whatsapp-secret', 'bot-secret')
      .send({ phone: PHONE, reason: 'Ya no voy' });

    expect(res.status).toBe(200);
    expect(m.cancelAppointment).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT_ID,
        appointmentId: APPOINTMENT_ID,
        requestedBy: 'client',
        destination: 'original',
        requireRefundEligible: true,
        clientPhone: PHONE,
      }),
    );
  });

  it('cancela aunque el teléfono resuelva como dueño del negocio', async () => {
    const appt = appointment(new Date(Date.now() + 48 * 3600_000).toISOString());
    const m = mocks(appt);
    (m.services.whatsapp.resolveByPhone as ReturnType<typeof vi.fn>).mockResolvedValue({
      role: 'owner',
      phone: PHONE,
      tenantId: TENANT_ID,
    });
    const app = appFor(whatsappRouter(m.services, {} as KeycloakVerifier));

    const res = await request(app)
      .post(`/api/public/whatsapp/appointments/${APPOINTMENT_ID}/cancel`)
      .query({ tenantId: TENANT_ID })
      .set('x-whatsapp-secret', 'bot-secret')
      .send({ phone: PHONE });

    expect(res.status).toBe(200);
    expect(m.cancelAppointment).toHaveBeenCalledTimes(1);
  });

  it('la ruta del bot no es capturada por /:tenantId/appointments/:id/cancel', async () => {
    const appt = appointment(new Date(Date.now() + 48 * 3600_000).toISOString());
    const m = mocks(appt);
    const app = express();
    app.use(express.json());
    app.use('/api/public/whatsapp', whatsappRouter(m.services, {} as KeycloakVerifier));
    app.use('/api/public', publicRouter(m.services, {} as KeycloakVerifier));
    app.use(notFoundHandler);
    app.use(errorHandler);

    const res = await request(app)
      .post(`/api/public/whatsapp/appointments/${APPOINTMENT_ID}/cancel`)
      .query({ tenantId: TENANT_ID })
      .set('x-whatsapp-secret', 'bot-secret')
      .send({ phone: PHONE });

    expect(res.status).toBe(200);
    expect(m.cancelAppointment).toHaveBeenCalledTimes(1);
  });

  it('rechaza cancelar una cita que no pertenece al teléfono', async () => {
    const appt = appointment(new Date(Date.now() + 48 * 3600_000).toISOString());
    const m = mocks(appt);
    (m.services.history.historyByClient as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    const app = appFor(whatsappRouter(m.services, {} as KeycloakVerifier));

    const res = await request(app)
      .post(`/api/public/whatsapp/appointments/${APPOINTMENT_ID}/cancel`)
      .query({ tenantId: TENANT_ID })
      .set('x-whatsapp-secret', 'bot-secret')
      .send({ phone: PHONE });

    expect(res.status).toBe(403);
    expect(m.cancelAppointment).not.toHaveBeenCalled();
  });
});

describe('RY-WHATSAPP-CANCEL-WINDOW', () => {
  function usecaseFor(startTime: string, appt = appointment(startTime)) {
    const updateStatus = vi.fn().mockImplementation(async (_t: string, _id: string, _v: number, patch: unknown) => ({
      ...appt,
      ...patch,
    }));
    const findById = vi.fn().mockResolvedValue({
      id: 'tx-charge',
      operation: 'charge',
      status: 'approved',
      providerTransactionId: 'provider-charge',
    });
    const repos = {
      appointments: { findById: vi.fn().mockResolvedValue(appt) },
      tenants: { findById: vi.fn().mockResolvedValue(tenant()) },
      timeSlots: { findByAppointment: vi.fn().mockResolvedValue([]) },
      paymentTransactions: { findById, findByInternalReference: vi.fn().mockResolvedValue(null) },
    };
    const uow = {
      withTransaction: vi.fn().mockImplementation(async (fn: (tx: unknown) => unknown) =>
        fn({
          appointments: { updateStatus },
          timeSlots: { removeForAppointment: vi.fn() },
          paymentTransactions: { create: vi.fn() },
        }),
      ),
    };
    const gateway = {
      name: 'fake',
      createRefund: vi.fn().mockResolvedValue({ providerTransactionId: 'refund-1' }),
    };
    const usecases = new BookingUseCases(repos as never, uow as never, gateway as never);
    return { usecases, updateStatus, gateway, findById };
  }

  it('dentro de la ventana cancela por teléfono aunque la cita no tenga clientId', async () => {
    const { usecases, updateStatus } = usecaseFor(new Date(Date.now() + 48 * 3600_000).toISOString());

    const cancelled = await usecases.cancelAppointment({
      tenantId: TENANT_ID,
      appointmentId: APPOINTMENT_ID,
      requestedBy: 'client',
      actor: PHONE,
      clientPhone: PHONE,
      requireRefundEligible: true,
    });

    expect(cancelled.status).toBe('cancelled');
    expect(updateStatus).toHaveBeenCalledTimes(1);
  });

  it('fuera de la ventana no cancela y obliga a pedir la devolución con estudio en la plataforma', async () => {
    const { usecases, updateStatus } = usecaseFor(new Date(Date.now() - 3600_000).toISOString());

    await expect(
      usecases.cancelAppointment({
        tenantId: TENANT_ID,
        appointmentId: APPOINTMENT_ID,
        requestedBy: 'client',
        actor: PHONE,
        clientPhone: PHONE,
        requireRefundEligible: true,
      }),
    ).rejects.toMatchObject({ code: 'OUTSIDE_CANCELLATION_WINDOW' });
    expect(updateStatus).not.toHaveBeenCalled();
  });

  it('reembolsa con el cobro aprobado cuando la referencia del anticipo quedó pendiente', async () => {
    const appt = appointment(new Date(Date.now() + 48 * 3600_000).toISOString());
    appt.paymentReference = 'RSV-WSP';
    appt.latestPaymentTransactionId = 'tx-charge';
    const { usecases, gateway, findById } = usecaseFor(appt.startTime, appt);

    await usecases.cancelAppointment({
      tenantId: TENANT_ID,
      appointmentId: APPOINTMENT_ID,
      requestedBy: 'client',
      actor: PHONE,
      clientPhone: PHONE,
      destination: 'original',
      requireRefundEligible: true,
    });

    expect(findById).toHaveBeenCalledWith(TENANT_ID, 'tx-charge');
    expect(gateway.createRefund).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: { providerTransactionId: 'provider-charge' } }),
    );
  });
});
