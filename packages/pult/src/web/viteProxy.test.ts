import { describe, expect, it } from "vitest";
import config from "../../vite.config";

describe("dev:web прокси", () => {
  it("проксирует /api, /healthz и /auth на сервер Пульта", () => {
    const proxy =
      (config as { server?: { proxy?: Record<string, string> } }).server?.proxy ?? {};
    expect(proxy["/api"]).toBe("http://127.0.0.1:3030");
    expect(proxy["/healthz"]).toBe("http://127.0.0.1:3030");
    expect(proxy["/auth"]).toBe("http://127.0.0.1:3030");
  });
});
