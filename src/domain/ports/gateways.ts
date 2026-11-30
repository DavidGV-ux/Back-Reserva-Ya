import { PaymentTransaction } from '../entities/payments';

export interface ProviderWebhookEnvelope {
  raw?: string;
  headers?: Record<string, unknown>;
  body?: unknown;
}

export interface HostedChargeIntent {
  mode: 'hosted';
  publicKey: string;
  amountInCents: number;
  currency: string;
  reference: string;
  signatureIntegrity: string;
}

export interface DemoChargeIntent {
  mode: 'demo';
  amountInCents: number;
  currency: string;
  reference: string;
}

export type ChargeIntent = HostedChargeIntent | DemoChargeIntent;

export interface PaymentGatewayProvider {
  readonly name: string;
  buildChargeIntent(input: {
    tenantId: string;
    internalReference: string;
    amount: number;
    currency: string;
  }): Promise<ChargeIntent>;
  createCharge(input: {
    tenantId: string;
    appointmentId: string;
    internalReference: string;
    amount: number;
    currency: string;
    idempotencyKey: string;
    metadata?: Record<string, unknown>;
  }): Promise<{ providerTransactionId: string; status: PaymentTransaction['status'] }>;
  createRefund(input: {
    tenantId: string;
    appointmentId: string;
    internalReference: string;
    amount: number;
    currency: string;
    idempotencyKey: string;
    metadata?: Record<string, unknown>;
  }): Promise<{ providerTransactionId: string; status: PaymentTransaction['status'] }>;
  confirmEvent(event: ProviderWebhookEnvelope | unknown): Promise<{
    provider: string;
    providerEventId: string;
    providerTransactionId?: string;
    operation: PaymentTransaction['operation'];
    internalReference: string;
    amount: number;
    currency: string;
    status: PaymentTransaction['status'];
    metadata?: Record<string, unknown>;
  }>;
  fetchChargeStatus(input: {
    internalReference: string;
  }): Promise<{
    providerTransactionId: string;
    status: PaymentTransaction['status'];
    amount: number;
    currency: string;
  } | null>;
}

export interface NotificationGateway {
  readonly channel: 'whatsapp' | 'email' | 'sms';
  send(input: {
    notificationId?: string;
    tenantId: string;
    appointmentId: string;
    to: string;
    type: 'confirmation' | 'reminder' | 'cancellation';
    message: string;
    subject?: string;
    html?: string;
    templateName?: string;
    templateLanguage?: string;
    templateParams?: string[];
  }): Promise<{ providerMessageId?: string }>;
}

export type RealmRole = 'ry_owner' | 'ry_professional' | 'ry_client' | 'ry_admin';

export interface IdentityUser {
  sub: string;
  enabled: boolean;
  email?: string;
  username: string;
  firstName?: string;
  lastName?: string;
}

export interface IdentityGateway {
  readonly provider: string;
  ensureRealmRole(sub: string, role: RealmRole): Promise<void>;
  createUser(input: {
    username: string;
    email?: string;
    firstName?: string;
    lastName?: string;
    temporaryPassword: string;
    persistentPassword?: boolean;
    requiredActions?: string[];
    enabled?: boolean;
  }): Promise<{ sub: string }>;
  setEnabled(sub: string, enabled: boolean): Promise<void>;
  updateUser(sub: string, input: { email?: string; firstName?: string; lastName?: string }): Promise<void>;
  deleteUser(sub: string): Promise<void>;
  findByEmail(email: string): Promise<IdentityUser | null>;
  findBySub(sub: string): Promise<IdentityUser | null>;
  sendVerifyEmail(sub: string, redirectUri: string): Promise<void>;
  resetPassword(sub: string, password: string): Promise<void>;
}
