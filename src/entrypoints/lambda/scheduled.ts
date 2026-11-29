import { bootServices } from '../../config/runtime';

export async function expiredPaymentsHandler(): Promise<{ statusCode: number; body: string }> {
  const boot = await bootServices();
  try {
    const result = await boot.services.payments.expirePendingPayments();
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ event: 'expire-pending-payments', ...result }));
    return {
      statusCode: 200,
      body: JSON.stringify({ event: 'expire-pending-payments', ...result }),
    };
  } finally {
    await boot.shutdown();
  }
}

export async function repairTimeSlotsHandler(): Promise<{ statusCode: number; body: string }> {
  const boot = await bootServices();
  try {
    const result = await boot.services.payments.repairTimeSlots();
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ event: 'repair-time-slots', ...result }));
    return {
      statusCode: 200,
      body: JSON.stringify({ event: 'repair-time-slots', ...result }),
    };
  } finally {
    await boot.shutdown();
  }
}

export async function sendRemindersHandler(): Promise<{ statusCode: number; body: string }> {
  const boot = await bootServices();
  try {
    const result = await boot.services.notifications.dispatchDueReminders();
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ event: 'send-reminders', ...result }));
    return {
      statusCode: 200,
      body: JSON.stringify({ event: 'send-reminders', ...result }),
    };
  } finally {
    await boot.shutdown();
  }
}

export const handler = expiredPaymentsHandler;
