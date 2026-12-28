import { createHash, randomBytes } from "node:crypto";
import { createLocalJWKSet, jwtVerify } from "jose";
import { z } from "zod";

/** Taskless (или сеть) не ответил — человеку `/login?why=off`. */
export class OidcUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OidcUnavailableError";
  }
}

/** Издатель ответил, но id_token не прошёл проверку — вход не создаём. */
export class OidcTokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OidcTokenError";
  }
}

export type OidcEndpoints = {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
};

export type IdTokenClaims = {
  sub: string;
  name: string | null;
  email: string | null;
};

export const OIDC_TIMEOUT_MS = 5000;

const discoverySchema = z.object({
  issuer: z.string().min(1),
  authorization_endpoint: z.string().url(),
  token_endpoint: z.string().url(),
  jwks_uri: z.string().url(),
});

const jwksSchema = z.object({
  keys: z.array(z.record(z.unknown())).min(1),
});

const tokenResponseSchema = z.object({
  id_token: z.string().min(1),
});

export function randomOpaqueToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

/** PKCE S256: challenge = base64url(sha256(verifier)). */
export function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

async function fetchOrUnavailable(
  url: string,
  init: RequestInit | undefined,
  what: string,
): Promise<Response> {
  try {
    return await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(OIDC_TIMEOUT_MS),
    });
  } catch {
    // Сеть/таймаут: в текст ошибки не тащим URL запроса с секретами.
    throw new OidcUnavailableError(`Taskless недоступен (${what})`);
  }
}

export type OidcClient = {
  /** `refresh: true` — всегда сходить в discovery (вход не должен пускать при лежащем Taskless). */
  discover(options?: { refresh?: boolean }): Promise<OidcEndpoints>;
  exchangeCode(input: {
    code: string;
    redirectUri: string;
    codeVerifier: string;
    clientId: string;
    clientSecret?: string | null;
  }): Promise<{ idToken: string }>;
  verifyIdToken(input: {
    idToken: string;
    clientId: string;
    nonce: string;
    now: Date;
  }): Promise<IdTokenClaims>;
};

export function createOidcClient(issuer: string): OidcClient {
  const normalizedIssuer = issuer.replace(/\/+$/, "");
  const discoveryUrl = `${normalizedIssuer}/.well-known/openid-configuration`;
  let cachedEndpoints: OidcEndpoints | null = null;
  let inflightDiscovery: Promise<OidcEndpoints> | null = null;

  async function discover(options: { refresh?: boolean } = {}): Promise<OidcEndpoints> {
    if (cachedEndpoints && !options.refresh) return cachedEndpoints;
    if (inflightDiscovery && !options.refresh) return inflightDiscovery;
    inflightDiscovery = (async () => {
      const response = await fetchOrUnavailable(
        discoveryUrl,
        { headers: { accept: "application/json" } },
        "discovery",
      );
      if (!response.ok) {
        throw new OidcUnavailableError(`Taskless discovery ответил ${response.status}`);
      }
      let raw: unknown;
      try {
        raw = await response.json();
      } catch {
        throw new OidcUnavailableError("Taskless discovery вернул не JSON");
      }
      const parsed = discoverySchema.safeParse(raw);
      if (!parsed.success || parsed.data.issuer !== normalizedIssuer) {
        throw new OidcUnavailableError("Taskless discovery не совпадает с издателем");
      }
      const endpoints: OidcEndpoints = {
        authorizationEndpoint: parsed.data.authorization_endpoint,
        tokenEndpoint: parsed.data.token_endpoint,
        jwksUri: parsed.data.jwks_uri,
      };
      cachedEndpoints = endpoints;
      return endpoints;
    })().finally(() => {
      inflightDiscovery = null;
    });
    return inflightDiscovery;
  }

  async function exchangeCode(input: {
    code: string;
    redirectUri: string;
    codeVerifier: string;
    clientId: string;
    clientSecret?: string | null;
  }): Promise<{ idToken: string }> {
    const endpoints = await discover();
    // client_id в теле обязателен всегда (get_sso_guide), даже вместе с секретом.
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code: input.code,
      redirect_uri: input.redirectUri,
      client_id: input.clientId,
      code_verifier: input.codeVerifier,
    });
    // Публичный клиент (PKCE) без секрета: поле не отправляем вовсе, а не пустым.
    const clientSecret = input.clientSecret?.trim();
    if (clientSecret) body.set("client_secret", clientSecret);
    const response = await fetchOrUnavailable(
      endpoints.tokenEndpoint,
      {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: body.toString(),
      },
      "token",
    );
    if (!response.ok) {
      throw new OidcUnavailableError(`Taskless token ответил ${response.status}`);
    }
    let raw: unknown;
    try {
      raw = await response.json();
    } catch {
      throw new OidcUnavailableError("Taskless token вернул не JSON");
    }
    const parsed = tokenResponseSchema.safeParse(raw);
    if (!parsed.success) {
      throw new OidcTokenError("В ответе Taskless нет id_token");
    }
    // Остальные поля ответа (access/refresh) не читаем и никуда не пишем.
    return { idToken: parsed.data.id_token };
  }

  async function verifyIdToken(input: {
    idToken: string;
    clientId: string;
    nonce: string;
    now: Date;
  }): Promise<IdTokenClaims> {
    const endpoints = await discover();
    const response = await fetchOrUnavailable(
      endpoints.jwksUri,
      { headers: { accept: "application/json" } },
      "jwks",
    );
    if (!response.ok) {
      throw new OidcUnavailableError(`Taskless JWKS ответил ${response.status}`);
    }
    let raw: unknown;
    try {
      raw = await response.json();
    } catch {
      throw new OidcUnavailableError("Taskless JWKS вернул не JSON");
    }
    const parsedJwks = jwksSchema.safeParse(raw);
    if (!parsedJwks.success) {
      throw new OidcUnavailableError("Taskless JWKS пуст или битый");
    }
    let jwks: ReturnType<typeof createLocalJWKSet>;
    try {
      jwks = createLocalJWKSet(
        parsedJwks.data as unknown as Parameters<typeof createLocalJWKSet>[0],
      );
    } catch {
      throw new OidcUnavailableError("Taskless JWKS не разобран");
    }

    let payload: Record<string, unknown>;
    try {
      const verified = await jwtVerify(input.idToken, jwks, {
        issuer: normalizedIssuer,
        audience: input.clientId,
        algorithms: ["RS256"],
        currentDate: input.now,
      });
      payload = verified.payload as Record<string, unknown>;
    } catch {
      throw new OidcTokenError("Подпись, издатель, получатель или срок id_token не прошли проверку");
    }

    if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
      throw new OidcTokenError("В id_token нет срока действия");
    }
    if (typeof payload.nonce !== "string" || payload.nonce !== input.nonce) {
      throw new OidcTokenError("nonce не совпадает");
    }
    if (typeof payload.sub !== "string" || payload.sub.length === 0) {
      throw new OidcTokenError("В id_token нет sub");
    }
    return {
      sub: payload.sub,
      name:
        typeof payload.name === "string" && payload.name.trim().length > 0
          ? payload.name
          : null,
      email:
        typeof payload.email === "string" && payload.email.trim().length > 0
          ? payload.email
          : null,
    };
  }

  return { discover, exchangeCode, verifyIdToken };
}
