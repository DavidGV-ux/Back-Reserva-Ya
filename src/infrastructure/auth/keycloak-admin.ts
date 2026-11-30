import { IdentityGateway, IdentityUser, RealmRole } from '../../domain/ports/gateways';
import { DomainError } from '../../shared/errors';

interface TokenResponse {
  access_token: string;
  expires_in: number;
}

interface KcRole {
  id: string;
  name: string;
}

interface KcUserRep {
  id?: string;
  sub?: string;
  username?: string;
  email?: string;
  enabled?: boolean;
  firstName?: string;
  lastName?: string;
}

/**
 * Adaptador del puerto `IdentityGateway` sobre la Admin REST API de Keycloak.
 * Usa un cliente confidencial con service account y el rol `manage-users`
 * (aprox. realm-management) para gestionar usuarios y roles de la app.
 */
export class KeycloakAdminGateway implements IdentityGateway {
  readonly provider = 'keycloak';

  private readonly baseUrl: string;
  private readonly realm: string;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly verifyClientId: string;
  private token: { value: string; expiresAt: number } | null = null;

  constructor(input: {
    baseUrl: string;
    realm: string;
    clientId: string;
    clientSecret: string;
    verifyClientId?: string;
  }) {
    this.baseUrl = input.baseUrl.replace(/\/$/, '');
    this.realm = input.realm;
    this.clientId = input.clientId;
    this.clientSecret = input.clientSecret;
    this.verifyClientId = input.verifyClientId ?? input.clientId;
  }

  private async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 30_000) {
      return this.token.value;
    }
    const url = `${this.baseUrl}/realms/${this.realm}/protocol/openid-connect/token`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: this.clientId,
        client_secret: this.clientSecret,
      }),
    });
    if (!res.ok) {
      throw new Error(
        `Identity provider token failed (${res.status}) for client ${this.clientId}`,
      );
    }
    const data = (await res.json()) as TokenResponse;
    this.token = {
      value: data.access_token,
      expiresAt: Date.now() + data.expires_in * 1000,
    };
    return this.token.value;
  }

  private async request(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<Response> {
    const token = await this.accessToken();
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401) {
      this.token = null;
    }
    return res;
  }

  private async userPath(sub: string): Promise<string | null> {
    const res = await this.request('GET', `/admin/realms/${this.realm}/users/${encodeURIComponent(sub)}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Identity provider user lookup failed (${res.status})`);
    return `/admin/realms/${this.realm}/users/${encodeURIComponent(sub)}`;
  }

  async findBySub(sub: string): Promise<IdentityUser | null> {
    const path = await this.userPath(sub);
    if (!path) return null;
    const user = (await (await this.request('GET', path)).json()) as KcUserRep;
    return {
      sub: String(user.id ?? user.sub ?? sub),
      enabled: Boolean(user.enabled),
      email: user.email,
      username: user.username ?? '',
      firstName: user.firstName,
      lastName: user.lastName,
    };
  }

  async findByEmail(email: string): Promise<IdentityUser | null> {
    const res = await this.request(
      'GET',
      `/admin/realms/${this.realm}/users?email=${encodeURIComponent(email)}&exact=true`,
    );
    if (!res.ok) throw new Error(`Identity provider user search failed (${res.status})`);
    const users = (await res.json()) as KcUserRep[];
    const match = users[0];
    if (!match) return null;
    return {
      sub: String(match.id ?? match.sub ?? ''),
      enabled: Boolean(match.enabled),
      email: match.email,
      username: match.username ?? '',
      firstName: match.firstName,
      lastName: match.lastName,
    };
  }

  async createUser(input: {
    username: string;
    email?: string;
    firstName?: string;
    lastName?: string;
    temporaryPassword: string;
    persistentPassword?: boolean;
    requiredActions?: string[];
    enabled?: boolean;
  }): Promise<{ sub: string }> {
    // `persistentPassword` solo define si la contraseña es definitiva. El email
    // NUNCA se marca verificado sin prueba: el autorregistro (que no pasa
    // requiredActions) encola VERIFY_EMAIL. Si el caller lo entrega explícitamente,
    // esa lista es la definitiva: el registro verificado por WhatsApp pasa []
    // porque ya hay prueba del número y no hay correo que verificar.
    const persistent = Boolean(input.persistentPassword);
    const requiredActions = input.requiredActions
      ? [...input.requiredActions]
      : persistent
        ? ['VERIFY_EMAIL']
        : [];
    const res = await this.request('POST', `/admin/realms/${this.realm}/users`, {
      username: input.username,
      email: input.email,
      firstName: input.firstName,
      lastName: input.lastName,
      enabled: input.enabled ?? true,
      emailVerified: false,
      requiredActions,
      credentials: [
        {
          type: 'password',
          value: input.temporaryPassword,
          temporary: input.requiredActions?.includes('UPDATE_PASSWORD') ?? !persistent,
        },
      ],
    });
    const expected = [201, 200];
    if (!expected.includes(res.status)) {
      // Solo reutilizar el usuario ante un 400 de DUPLICADO. Un 400 por
      // contraseña inválida debe propagarse con su motivo, no buscar otro usuario.
      let detail = '';
      if (res.status === 400) {
        try {
          const body = (await res.json()) as {
            errorMessage?: string;
            error_description?: string;
            error?: string;
          };
          detail = String(body.errorMessage ?? body.error_description ?? body.error ?? '');
        } catch {
          // Respuesta sin cuerpo JSON: no hay motivo que propagar.
        }
      }
      if (res.status === 400 && input.email && /exist|duplicate|already|conflict/i.test(detail)) {
        const existing = await this.findByEmail(input.email);
        if (existing?.sub) return { sub: existing.sub };
      }
      throw new Error(
        `Identity provider user creation failed (${res.status})${detail ? `: ${detail.slice(0, 200)}` : ''}`,
      );
    }
    const location = res.headers.get('location');
    if (!location) {
      throw new Error('Identity provider did not return a user location');
    }
    return { sub: decodeURIComponent(location.split('/').filter(Boolean).pop() ?? '') };
  }

  async setEnabled(sub: string, enabled: boolean): Promise<void> {
    const path = await this.userPath(sub);
    if (!path) throw new Error(`Identity provider user ${sub} not found`);
    const res = await this.request('PUT', path, { enabled });
    if (!res.ok && res.status !== 204) {
      throw new Error(`Identity provider user update failed (${res.status})`);
    }
  }

  async updateUser(
    sub: string,
    input: { email?: string; firstName?: string; lastName?: string },
  ): Promise<void> {
    const path = await this.userPath(sub);
    if (!path) throw new Error(`Identity provider user ${sub} not found`);
    // El PUT reemplaza la representación: partial-upsert borraría username,
    // enabled o requiredActions que el panel de perfil no conoce.
    const current = (await (await this.request('GET', path)).json()) as Record<string, unknown>;
    const res = await this.request('PUT', path, { ...current, ...input });
    if (!res.ok) {
      throw new Error(`Identity provider user update failed (${res.status})`);
    }
  }

  async deleteUser(sub: string): Promise<void> {
    const path = await this.userPath(sub);
    if (!path) return;
    const res = await this.request('DELETE', path);
    if (!res.ok && res.status !== 204 && res.status !== 404) {
      throw new Error(`Identity provider user delete failed (${res.status})`);
    }
  }

  async ensureRealmRole(sub: string, role: RealmRole): Promise<void> {
    const path = await this.userPath(sub);
    if (!path) {
      throw new Error(`Identity provider user ${sub} not found`);
    }
    const rolePath = `/admin/realms/${this.realm}/roles/${role}`;
    const roleRes = await this.request('GET', rolePath);
    if (!roleRes.ok) throw new Error(`Identity provider realm role ${role} not found`);
    const roleRep = (await roleRes.json()) as KcRole;

    const gathered = await this.request('GET', `${path}/role-mappings/realm`);
    if (!gathered.ok) throw new Error(`Identity provider role listing failed (${gathered.status})`);
    const current = (await gathered.json()) as KcRole[];
    if (current.some((r) => r.name === role)) return;

    const mapped = await this.request('POST', `${path}/role-mappings/realm`, [roleRep]);
    if (!mapped.ok && mapped.status !== 204) {
      throw new Error(`Identity provider role mapping failed (${mapped.status})`);
    }
  }

  async sendVerifyEmail(sub: string, redirectUri: string): Promise<void> {
    const path = await this.userPath(sub);
    if (!path) throw new Error(`Identity provider user ${sub} not found`);
    const query = new URLSearchParams({
      client_id: this.verifyClientId,
      redirect_uri: redirectUri,
    });
    const res = await this.request('PUT', `${path}/send-verify-email?${query.toString()}`);
    if (!res.ok && res.status !== 204) {
      throw new Error(`Identity provider verification email failed (${res.status})`);
    }
  }

  async resetPassword(sub: string, password: string): Promise<void> {
    const path = await this.userPath(sub);
    if (!path) throw new Error(`Identity provider user ${sub} not found`);
    const res = await this.request('PUT', `${path}/reset-password`, {
      type: 'password',
      value: password,
      temporary: false,
    });
    if (!res.ok && res.status !== 204) {
      const reason = await res
        .json()
        .then((body: unknown) => {
          const parsed = body as {
            errorMessage?: string;
            error_description?: string;
            error?: string;
          };
          return [parsed?.errorMessage, parsed?.error_description, parsed?.error]
            .filter(Boolean)
            .join(' ');
        })
        .catch(() => '');
      // Keycloak aplica passwordHistory(3): distingue ese caso de una política
      // incumplida para que la UI pueda decir qué hacer con la contraseña.
      if (/histor|old password|previous password|recently used/i.test(reason)) {
        throw new DomainError('PASSWORD_REUSED', 'password was used before');
      }
      throw new DomainError('PASSWORD_REJECTED', `password reset failed (${res.status})`);
    }
  }
}