import nodemailer from "nodemailer";
import type { AlertMailer } from "./alerts.js";
import type { SmtpConfig } from "./alerts.config.js";

/** SMTP-отправка запасного письма. Ошибки наружу отдаём без раскрытия данных. */
export function createSmtpMailer(config: SmtpConfig): AlertMailer {
  const transport = nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure,
    auth: config.user ? { user: config.user, pass: config.pass } : undefined,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 10_000,
  });
  return async (mail) => {
    await transport.sendMail({
      from: config.from,
      to: mail.to,
      subject: mail.subject,
      text: mail.text,
    });
  };
}
