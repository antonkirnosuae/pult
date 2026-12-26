import { describe, expect, it, vi } from "vitest";
import { createSmtpMailer } from "./mailer.js";

const mocks = vi.hoisted(() => ({
  createTransport: vi.fn((_options: Record<string, unknown>) => ({
    sendMail: vi.fn(async () => ({ accepted: ["owner@example.com"] })),
  })),
}));

vi.mock("nodemailer", () => ({
  default: { createTransport: mocks.createTransport },
}));

describe("server/mailer", () => {
  it("задаёт таймауты nodemailer по 10 секунд: connect, greeting и socket", () => {
    createSmtpMailer({
      host: "smtp.example",
      port: 587,
      secure: false,
      user: "user",
      pass: "secret",
      from: "pult@example.com",
      to: "owner@example.com",
    });

    expect(mocks.createTransport).toHaveBeenCalledTimes(1);
    expect(mocks.createTransport.mock.calls[0]![0]).toMatchObject({
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 10_000,
    });
  });
});
