import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const portSchema = z.coerce.number().int().min(1).max(65535);

export const DEFAULT_OIDC_ISSUER = "https://taskless.ru/api";

export type PultConfig = {
  version: string;
  host: string;
  port: number;
  webDir: string;
  dbPath: string;
  /** Единственный человек, которому разрешён вход (claim `sub` из Taskless). */
  ownerSub: string;
  oidcIssuer: string;
  oidcClientId: string;
  /** Секрет необязателен: без него Пульт — публичный клиент с PKCE. */
  oidcClientSecret: string;
  /** Публичный адрес Пульта (для redirect_uri и проверки Origin). */
  publicUrl: string;
  /** Куда ведут кнопки «Попросить приглашение»; только https, иначе null. */
  inviteContactUrl: string | null;
  /** Главный ключ шифрования ключей сервисов; пусто — хранение ключей выключено. */
  secretsKey: string;
};

export type DefaultConfigOptions = {
  /**
   * Проверять ли обязательные настройки входа. Сервер (`defaultConfig()` и
   * `buildApp`) никогда не поднимается без них; `import.ts` читает только путь
   * к базе и передаёт `false`.
   */
  requireAuth?: boolean;
};

function readPackageVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(resolve(packageRoot, "package.json"), "utf8")) as {
      version?: unknown;
    };
    return typeof pkg.version === "string" && pkg.version.length > 0 ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function parsePort(raw: string, name: string): number {
  const parsed = portSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Невалидный ${name}: ${JSON.stringify(raw)} — ожидается целое число 1..65535`);
  }
  return parsed.data;
}

function cleanEnv(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function normalizeInviteContactUrl(
  raw: string | null | undefined,
): string | null {
  const cleaned = raw == null ? undefined : cleanEnv(raw);
  if (!cleaned) return null;
  try {
    const url = new URL(cleaned);
    if (url.protocol !== "https:") return null;
    return cleaned;
  } catch {
    return null;
  }
}

function parseHttpUrl(raw: string, name: string): string {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error("ожидается http или https");
    }
    return raw.replace(/\/+$/, "");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Невалидный ${name}: ${JSON.stringify(raw)} — ${reason}`);
  }
}

/** Чего не хватает для закрытого входа. Пустой список — всё настроено. */
export function missingAuthConfig(config: PultConfig): string[] {
  const missing: string[] = [];
  if (config.ownerSub.trim().length === 0) missing.push("PULT_OWNER_SUB");
  if (config.oidcClientId.trim().length === 0) missing.push("PULT_OIDC_CLIENT_ID");
  return missing;
}

export function assertAuthConfig(config: PultConfig): void {
  const missing = missingAuthConfig(config);
  if (missing.length > 0) {
    throw new Error(
      `Не заданы обязательные настройки входа в Пульт: ${missing.join(", ")}. ` +
        "Без них сервер не запускается — молча открытым Пульт не бывает.",
    );
  }
}

export function defaultConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: DefaultConfigOptions = {},
): PultConfig {
  const rawPort = env.PULT_PORT ?? env.PORT;
  const port =
    rawPort === undefined
      ? 3030
      : parsePort(rawPort, env.PULT_PORT !== undefined ? "PULT_PORT" : "PORT");
  const host = cleanEnv(env.PULT_HOST) ?? "127.0.0.1";
  const oidcIssuer = parseHttpUrl(
    cleanEnv(env.PULT_OIDC_ISSUER) ?? cleanEnv(env.PULT_ISSUER) ?? DEFAULT_OIDC_ISSUER,
    "PULT_OIDC_ISSUER",
  );
  const publicUrl = parseHttpUrl(
    cleanEnv(env.PULT_PUBLIC_URL) ?? cleanEnv(env.PULT_ORIGIN) ?? `http://${host}:${port}`,
    "PULT_PUBLIC_URL",
  );
  const config: PultConfig = {
    version: env.PULT_VERSION ?? readPackageVersion(),
    host,
    port,
    webDir: env.PULT_WEB_DIR ?? resolve(packageRoot, "dist/web"),
    dbPath: env.PULT_DB_PATH ?? resolve(packageRoot, "data/pult.sqlite"),
    ownerSub: cleanEnv(env.PULT_OWNER_SUB) ?? "",
    oidcIssuer,
    oidcClientId: cleanEnv(env.PULT_OIDC_CLIENT_ID) ?? cleanEnv(env.PULT_CLIENT_ID) ?? "",
    oidcClientSecret:
      cleanEnv(env.PULT_OIDC_CLIENT_SECRET) ?? cleanEnv(env.PULT_CLIENT_SECRET) ?? "",
    publicUrl,
    inviteContactUrl: normalizeInviteContactUrl(env.PULT_INVITE_CONTACT_URL),
    secretsKey: cleanEnv(env.PULT_SECRETS_KEY) ?? "",
  };
  if (options.requireAuth !== false) assertAuthConfig(config);
  return config;
}
