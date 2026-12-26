import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { buildApp, openDb } from "./app.js";
import { stripQueryString } from "./logger.js";

const AUTH = {
  ownerSub: "owner",
  oidcIssuer: "https://taskless.ru/api",
  oidcClientId: "tl_client",
  oidcClientSecret: "tlsec_secret",
  publicUrl: "http://127.0.0.1:3030",
};
const WEBHOOK = "https://hooks.invalid/secret-webhook-token";

describe("server/logger: ошибки 500 в журнале", () => {
  it("маршрут бросает ошибку: в журнале метод, путь без query, сообщение и стек, но нет ключа сборщика, cookie и адреса вебхука", async () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(String(chunk));
        callback();
      },
    });
    const db = openDb(":memory:");
    const app = await buildApp({
      db,
      config: { ...AUTH, version: "1.0.0", webDir: "/nonexistent-pult-web" },
      logger: { level: "info", stream },
      alerts: { webhookUrl: WEBHOOK, publicUrl: AUTH.publicUrl, fetch: async () => new Response(null, { status: 204 }), mailer: null },
    });
    app.get("/boom", async () => {
      throw new Error(`маршрут сломан: ${WEBHOOK}`);
    });

    const response = await app.inject({
      method: "GET",
      url: "/boom?key=query_secret&token=query_token",
      headers: {
        "x-pult-key": "builder_key_secret",
        cookie: "pult_session=cookie_secret",
        authorization: "Bearer auth_secret",
      },
    });
    expect(response.statusCode).toBe(500);
    await app.close();

    const journal = chunks.join("");
    expect(journal).toContain("GET");
    expect(journal).toContain("/boom");
    expect(journal).toContain("маршрут сломан");
    expect(journal).toContain("stack");
    expect(journal).toContain("at ");
    expect(journal).not.toContain("query_secret");
    expect(journal).not.toContain("query_token");
    expect(journal).not.toContain("builder_key_secret");
    expect(journal).not.toContain("cookie_secret");
    expect(journal).not.toContain("auth_secret");
    expect(journal).not.toContain(WEBHOOK);
    expect(journal).not.toContain("x-pult-key");
    expect(journal).not.toContain("cookie");
    expect(journal).not.toContain("authorization");
    expect(stripQueryString("/api/state?secret=1")).toBe("/api/state");
  });
});
