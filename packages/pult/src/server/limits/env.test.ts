import { describe, expect, it } from "vitest";
import { readLimitsEnv } from "./env.js";

describe("server/limits/env", () => {
  it("без ключей источники молча выключены; пустая строка равна отсутствию ключа", () => {
    expect(readLimitsEnv({})).toEqual({ teamclaude: null, timeweb: null });
    expect(
      readLimitsEnv({
        PULT_TEAMCLAUDE_API_KEY: "   ",
        TEAMCLAUDE_API_KEY: "",
        TIMEWEB_CLOUD_TOKEN: " ",
      }),
    ).toEqual({ teamclaude: null, timeweb: null });
  });

  it("читает адрес и ключ TeamClaude и токен Timeweb из окружения", () => {
    const env = readLimitsEnv({
      PULT_TEAMCLAUDE_URL: "https://claude.example/",
      PULT_TEAMCLAUDE_API_KEY: "tc-secret",
      TIMEWEB_CLOUD_TOKEN: "tw-secret",
    });
    expect(env).toEqual({
      teamclaude: { url: "https://claude.example/teamclaude/quota", apiKey: "tc-secret" },
      timeweb: {
        url: "https://api.timeweb.cloud/api/v1/account/finances",
        token: "tw-secret",
      },
    });
  });

  it("понимает альтернативные имена и полный адрес без переписывания пути", () => {
    const env = readLimitsEnv({
      TEAMCLAUDE_URL: "https://proxy.example/custom/quota",
      TEAMCLAUDE_API_KEY: "tc",
      TIMEWEB_API_URL: "https://api.timeweb.cloud/api/v1",
      PULT_TIMEWEB_TOKEN: "tw",
    });
    expect(env.teamclaude).toEqual({
      url: "https://proxy.example/custom/quota",
      apiKey: "tc",
    });
    expect(env.timeweb).toEqual({
      url: "https://api.timeweb.cloud/api/v1/account/finances",
      token: "tw",
    });
  });
});
