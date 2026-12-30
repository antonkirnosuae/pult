/**
 * Шифрование ключей сервисов (PULT-61): AES-256-GCM из node:crypto.
 * Главный ключ приходит только из окружения сервера; шифртекст привязан к
 * пространству и сервису (AAD), поэтому перенесённая строка не расшифруется.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const FORMAT = "v1";

export type SealContext = { spaceId: string; service: string };

/**
 * Главный ключ из окружения: 32 байта в base64 или hex. Пусто — хранилище
 * выключено (null). Непонятное значение — ошибка запуска: молча выключить
 * функцию из-за опечатки хуже. Само значение в сообщение не попадает.
 */
export function parseMasterKey(raw: string): Buffer | null {
  const value = raw.trim();
  if (value.length === 0) return null;
  if (/^[0-9a-fA-F]{64}$/.test(value)) return Buffer.from(value, "hex");
  if (/^[A-Za-z0-9+/]{43}=?$/.test(value)) return Buffer.from(value, "base64");
  throw new Error("Невалидный PULT_SECRETS_KEY: ожидается 32 байта в base64 или hex");
}

function aad(context: SealContext): Buffer {
  return Buffer.from(JSON.stringify([FORMAT, context.spaceId, context.service]), "utf8");
}

export function seal(masterKey: Buffer, context: SealContext, plain: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, masterKey, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad(context));
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const parts = [iv, cipher.getAuthTag(), data].map((part) => part.toString("base64"));
  return [FORMAT, ...parts].join(".");
}

/** null — другой главный ключ, чужое пространство/сервис или испорченная запись. */
export function unseal(masterKey: Buffer, context: SealContext, sealed: string): string | null {
  const [format, iv, tag, data, ...rest] = sealed.split(".");
  if (format !== FORMAT || !iv || !tag || data === undefined || rest.length > 0) return null;
  try {
    // authTagLength обязателен: иначе GCM примет и обрезанную метку.
    const decipher = createDecipheriv(ALGORITHM, masterKey, Buffer.from(iv, "base64"), {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(aad(context));
    decipher.setAuthTag(Buffer.from(tag, "base64"));
    return Buffer.concat([
      decipher.update(Buffer.from(data, "base64")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    return null;
  }
}
