/**
 * Настройки доставки тревог из окружения. Адрес вебхука — секрет: никогда не
 * попадает в текст ошибки и в журнал, ошибка валидации называет только
 * переменную окружения, а не её значение.
 */
export type SmtpConfig = {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
  from: string;
  to: string;
};

export type AlertConfig = {
  webhookUrl: string | null;
  publicUrl: string;
  smtp: SmtpConfig | null;
  mailTo: string | null;
  /** Токен бота Telegram. Секрет: стоит в адресе запроса, наружу не отдаётся. */
  telegramBotToken?: string | null;
};

export type AlertConfigBase = {
  host: string;
  port: number;
};

function parseWebhookUrl(raw: string | undefined, envName: string): string | null {
  if (raw === undefined) return null;
  const value = raw.trim();
  if (value === "") return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`Невалидный адрес вебхука в ${envName}: ожидается URL http(s)`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Невалидный адрес вебхука в ${envName}: ожидается URL http(s)`);
  }
  return value;
}

function parseSmtpPort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return 587;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Невалидный PULT_SMTP_PORT: ожидается целое число 1..65535");
  }
  return port;
}

function parseBool(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  const value = raw.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes";
}

export function readAlertConfig(
  env: NodeJS.ProcessEnv = process.env,
  base: AlertConfigBase = { host: "127.0.0.1", port: 3030 },
): AlertConfig {
  const webhookEnvName = env.PULT_WEBHOOK_URL !== undefined ? "PULT_WEBHOOK_URL" : "PULT_ALERT_WEBHOOK_URL";
  const rawWebhook = env.PULT_WEBHOOK_URL ?? env.PULT_ALERT_WEBHOOK_URL;
  const webhookUrl = parseWebhookUrl(rawWebhook, webhookEnvName);
  const publicHost = base.host === "0.0.0.0" || base.host === "::" ? "127.0.0.1" : base.host;
  const publicUrl = env.PULT_PUBLIC_URL?.trim() || `http://${publicHost}:${base.port}`;
  const mailTo = (env.PULT_MAIL_TO ?? env.PULT_SMTP_TO ?? "").trim() || null;
  const telegramBotToken = (env.PULT_TELEGRAM_BOT_TOKEN ?? "").trim() || null;
  const smtpHost = (env.PULT_SMTP_HOST ?? "").trim();
  let smtp: SmtpConfig | null = null;
  if (smtpHost !== "") {
    smtp = {
      host: smtpHost,
      port: parseSmtpPort(env.PULT_SMTP_PORT),
      secure: parseBool(env.PULT_SMTP_SECURE),
      user: env.PULT_SMTP_USER ?? "",
      pass: env.PULT_SMTP_PASS ?? "",
      from: (env.PULT_SMTP_FROM ?? "pult@localhost").trim() || "pult@localhost",
      to: mailTo ?? "",
    };
  }
  return { webhookUrl, publicUrl, smtp, mailTo, telegramBotToken };
}
