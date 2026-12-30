import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEFAULT_OIDC_ISSUER, defaultConfig } from "./config.js";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const AUTH_ENV = {
  PULT_OWNER_SUB: "owner-sub",
  PULT_OIDC_CLIENT_ID: "tl_client",
  PULT_OIDC_CLIENT_SECRET: "tlsec_secret",
};

describe("server/config", () => {
  it("дефолты без настроек входа не дают серверу стартовать и говорят, чего не хватает", () => {
    expect(() => defaultConfig({})).toThrow(/PULT_OWNER_SUB/);
    expect(() => defaultConfig({})).toThrow(/PULT_OIDC_CLIENT_ID/);
    expect(() => defaultConfig({})).not.toThrow(/PULT_OIDC_CLIENT_SECRET/);
    const lenient = defaultConfig({}, { requireAuth: false });
    expect(lenient).toMatchObject({
      host: "127.0.0.1",
      port: 3030,
      oidcIssuer: DEFAULT_OIDC_ISSUER,
      publicUrl: "http://127.0.0.1:3030",
      ownerSub: "",
      oidcClientId: "",
      oidcClientSecret: "",
    });
    expect(lenient.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(lenient.webDir).toBe(resolve(packageRoot, "dist/web"));
    expect(lenient.dbPath).toBe(resolve(packageRoot, "data/pult.sqlite"));
  });

  it("читает окружение, а PULT_PORT важнее PORT; issuer по умолчанию Taskless", () => {
    const config = defaultConfig({
      ...AUTH_ENV,
      PULT_PORT: "4042",
      PORT: "4041",
      PULT_VERSION: "9.9.9",
      PULT_HOST: "0.0.0.0",
      PULT_WEB_DIR: "/srv/pult/web",
      PULT_DB_PATH: "/srv/pult/db.sqlite",
    });
    expect(config).toEqual({
      version: "9.9.9",
      host: "0.0.0.0",
      port: 4042,
      webDir: "/srv/pult/web",
      dbPath: "/srv/pult/db.sqlite",
      ownerSub: "owner-sub",
      oidcIssuer: "https://taskless.ru/api",
      oidcClientId: "tl_client",
      oidcClientSecret: "tlsec_secret",
      publicUrl: "http://0.0.0.0:4042",
      inviteContactUrl: null,
      secretsKey: "",
    });
    expect(defaultConfig({ ...AUTH_ENV, PORT: "4043" }).port).toBe(4043);
  });

  it("читает PULT_SECRETS_KEY из окружения, пустое значение — хранилище выключено", () => {
    const master = "A".repeat(43) + "=";
    expect(defaultConfig({ ...AUTH_ENV, PULT_SECRETS_KEY: ` ${master} ` }).secretsKey).toBe(
      master,
    );
    expect(defaultConfig({ ...AUTH_ENV, PULT_SECRETS_KEY: "   " }).secretsKey).toBe("");
    expect(defaultConfig({ ...AUTH_ENV }).secretsKey).toBe("");
  });

  it("PULT_INVITE_CONTACT_URL принимает только https-адрес, иначе null", () => {
    expect(
      defaultConfig({ ...AUTH_ENV, PULT_INVITE_CONTACT_URL: " https://t.me/pult " })
        .inviteContactUrl,
    ).toBe("https://t.me/pult");
    for (const raw of ["", "   ", "javascript:alert(1)", "http://pult.example", "не-адрес"]) {
      expect(
        defaultConfig({ ...AUTH_ENV, PULT_INVITE_CONTACT_URL: raw }).inviteContactUrl,
        raw,
      ).toBeNull();
    }
  });

  it("поддерживает алиасы ключей и адресов, обрезает пробелы и нормализует слэши", () => {
    const config = defaultConfig({
      PULT_OWNER_SUB: "  owner  ",
      PULT_CLIENT_ID: "  tl_alias ",
      PULT_CLIENT_SECRET: " secret ",
      PULT_OIDC_ISSUER: "https://taskless.ru/api/",
      PULT_ORIGIN: "https://pult.example.com/",
    });
    expect(config).toMatchObject({
      ownerSub: "owner",
      oidcClientId: "tl_alias",
      oidcClientSecret: "secret",
      oidcIssuer: "https://taskless.ru/api",
      publicUrl: "https://pult.example.com",
      host: "127.0.0.1",
      port: 3030,
    });
  });

  it("по отдельности называет каждую пропущенную настройку (пустая строка = не задано), секрет OIDC необязателен", () => {
    expect(() =>
      defaultConfig({ PULT_OIDC_CLIENT_ID: "id", PULT_OIDC_CLIENT_SECRET: "sec" }),
    ).toThrow(/PULT_OWNER_SUB/);
    expect(() =>
      defaultConfig({ ...AUTH_ENV, PULT_OIDC_CLIENT_ID: "   " }),
    ).toThrow(/PULT_OIDC_CLIENT_ID/);
    const noSecret = defaultConfig({ ...AUTH_ENV, PULT_OIDC_CLIENT_SECRET: "" });
    expect(noSecret.oidcClientSecret).toBe("");
    try {
      defaultConfig({ PULT_OWNER_SUB: "owner" });
      throw new Error("должно было упасть");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      expect(message).toContain("PULT_OIDC_CLIENT_ID");
      expect(message).not.toContain("PULT_OIDC_CLIENT_SECRET");
      expect(message).not.toContain("PULT_OWNER_SUB");
    }
  });

  it("падает на заданном невалидном порте вместо молчаливой подмены", () => {
    for (const raw of ["30o0", "0", "65536", "3030.5", ""]) {
      expect(() => defaultConfig({ ...AUTH_ENV, PULT_PORT: raw }), raw).toThrow(/Невалидный PULT_PORT/);
      expect(() => defaultConfig({ ...AUTH_ENV, PORT: raw }), raw).toThrow(/Невалидный PORT/);
    }
  });

  it("падает на невалидном URL издателя или публичного адреса", () => {
    expect(() => defaultConfig({ ...AUTH_ENV, PULT_OIDC_ISSUER: "ftp://taskless.ru/api" })).toThrow(
      /Невалидный PULT_OIDC_ISSUER/,
    );
    expect(() => defaultConfig({ ...AUTH_ENV, PULT_OIDC_ISSUER: "не-адрес" })).toThrow(
      /Невалидный PULT_OIDC_ISSUER/,
    );
    expect(() => defaultConfig({ ...AUTH_ENV, PULT_PUBLIC_URL: "javascript:alert(1)" })).toThrow(
      /Невалидный PULT_PUBLIC_URL/,
    );
  });
});
