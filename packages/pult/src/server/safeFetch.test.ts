import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildAlertRuntime, sendTestAlert } from "./alerts.js";
import { probeSite } from "./checks/site-probe.js";
import {
  BLOCKED_ADDRESS_MESSAGE,
  MAX_BODY_BYTES,
  SafeFetchError,
  isBlockedAddress,
  safeFetch,
  safeRequest,
  type AddressResolver,
} from "./safeFetch.js";

const servers: http.Server[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function listen(handler: http.RequestListener): Promise<{ url: string; port: number }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  servers.push(server);
  const port = (server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}`, port };
}

/** Локальный сервер тестов на 127.0.0.1 разрешён, всё остальное — по строгим правилам. */
const allowLocal = (address: string): boolean =>
  address === "127.0.0.1" || !isBlockedAddress(address);

function localResolver(address = "127.0.0.1"): AddressResolver {
  return async () => [{ address, family: 4 }];
}

describe("safeFetch: таблица внутренних адресов", () => {
  const blockedAddresses = [
    "127.0.0.1",
    "10.0.0.1",
    "172.16.0.1",
    "172.31.255.254",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "::1",
    "2001:1::1",
    "2001:2::1",
    "fc00::1",
    "fd12:3456::1",
    "fe80::1",
    "::ffff:127.0.0.1",
    "0.0.0.0",
    "2130706433",
    "0x7f000001",
    "0x7f.0.0.1",
    "0177.0.0.1",
  ];

  const blockedUrls = [
    "http://127.0.0.1/",
    "http://10.0.0.1/",
    "http://172.16.0.1/",
    "http://192.168.1.1/",
    "http://169.254.169.254/latest/meta-data",
    "http://100.64.0.1/",
    "http://[::1]/",
    "http://[2001:2::1]/",
    "http://[fc00::1]/",
    "http://[fd12:3456::1]/",
    "http://[fe80::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://0.0.0.0/",
    "http://2130706433/",
    "http://0x7f000001/",
    "http://0x7f.0.0.1/",
    "http://0177.0.0.1/",
  ];

  it("классификатор отклоняет loopback, частные, link-local, CGNAT, multicast, нулевые, служебные и IPv4 в IPv6", () => {
    for (const address of blockedAddresses) {
      expect(isBlockedAddress(address), address).toBe(true);
    }
    for (const address of [
      "8.8.8.8",
      "93.184.216.34",
      "1.1.1.1",
      "2606:4700:4700::1111",
      "2001:4860:4860::8888",
    ]) {
      expect(isBlockedAddress(address), address).toBe(false);
    }
    expect(isBlockedAddress("224.0.0.1")).toBe(true);
    expect(isBlockedAddress("255.255.255.255")).toBe(true);
    expect(isBlockedAddress("::")).toBe(true);
    expect(isBlockedAddress("2001:db8::1")).toBe(true);
    expect(isBlockedAddress("64:ff9b::127.0.0.1")).toBe(true);
    expect(isBlockedAddress("не-адрес")).toBe(true);
  });

  it("все адреса таблицы отклонены до соединения: запрос не создаётся, DNS не спрашивается, IP нет в ошибке", async () => {
    const httpSpy = vi.spyOn(http, "request").mockImplementation(() => {
      throw new Error("соединение не должно создаваться");
    });
    const httpsSpy = vi.spyOn(https, "request").mockImplementation(() => {
      throw new Error("соединение не должно создаваться");
    });
    const resolver = vi.fn<AddressResolver>(async () => {
      throw new Error("DNS не должен спрашиваться для IP-литерала");
    });

    for (const url of blockedUrls) {
      const error = await safeRequest(url, { resolve: resolver }).catch((caught: unknown) => caught);
      expect(error, url).toBeInstanceOf(SafeFetchError);
      expect((error as SafeFetchError).code, url).toBe("blocked_address");
      expect((error as Error).message, url).toBe(BLOCKED_ADDRESS_MESSAGE);
      expect((error as Error).message).not.toMatch(/\d+\.\d+\.\d+\.\d+|169\.254|127\.0\.0\.1|::1/);
    }
    expect(httpSpy).not.toHaveBeenCalled();
    expect(httpsSpy).not.toHaveBeenCalled();
    expect(resolver).not.toHaveBeenCalled();
  });

  it("живой местный сервер не получает ни одного запроса, если адрес внутренний", async () => {
    let hits = 0;
    const { url } = await listen((_request, response) => {
      hits += 1;
      response.writeHead(200);
      response.end("ok");
    });
    const error = await safeRequest(url).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SafeFetchError);
    expect((error as Error).message).toBe(BLOCKED_ADDRESS_MESSAGE);
    expect(hits).toBe(0);
  });
});

describe("safeFetch: схема, логин и пароль", () => {
  it("разрешены только http/https и никаких логина/пароля в адресе", async () => {
    const httpSpy = vi.spyOn(http, "request").mockImplementation(() => {
      throw new Error("соединение не должно создаваться");
    });
    const resolver = vi.fn<AddressResolver>(async () => [{ address: "93.184.216.34", family: 4 }]);

    for (const url of [
      "ftp://example.com/file",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "http://user:pass@example.com/",
      "http://user@example.com/",
      "https://:secret@example.com/",
    ]) {
      const error = await safeRequest(url, { resolve: resolver }).catch((caught: unknown) => caught);
      expect(error, url).toBeInstanceOf(SafeFetchError);
      expect((error as SafeFetchError).code, url).toBe("invalid_url");
    }
    expect(httpSpy).not.toHaveBeenCalled();
    expect(resolver).not.toHaveBeenCalled();
  });
});

describe("safeFetch: редиректы и проверка фактического адреса", () => {
  it("редирект с публичного адреса на внутренний IP отклонён, IP не попадает в ошибку", async () => {
    let hits = 0;
    const { port } = await listen((_request, response) => {
      hits += 1;
      response.writeHead(302, { location: "http://169.254.169.254/latest/meta-data" });
      response.end();
    });
    const error = await safeRequest(`http://public.example:${port}/`, {
      resolve: localResolver(),
      checkAddress: allowLocal,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SafeFetchError);
    expect((error as SafeFetchError).code).toBe("blocked_address");
    expect((error as Error).message).toBe(BLOCKED_ADDRESS_MESSAGE);
    expect((error as Error).message).not.toContain("169.254");
    expect(hits).toBe(1);
  });

  it("редирект на имя, которое разрешается во внутренний адрес, отклонён до соединения", async () => {
    const { port } = await listen((_request, response) => {
      response.writeHead(302, { location: "http://internal.example/secret" });
      response.end();
    });
    const asked: string[] = [];
    const resolver: AddressResolver = async (hostname) => {
      asked.push(hostname);
      return hostname === "internal.example"
        ? [{ address: "10.0.0.7", family: 4 }]
        : [{ address: "127.0.0.1", family: 4 }];
    };
    const error = await safeRequest(`http://public.example:${port}/`, {
      resolve: resolver,
      checkAddress: allowLocal,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SafeFetchError);
    expect((error as Error).message).toBe(BLOCKED_ADDRESS_MESSAGE);
    expect((error as Error).message).not.toContain("10.0.0.7");
    expect(asked).toEqual(["public.example", "internal.example"]);
  });

  it("имя, у которого второй ответ DNS внутренний, отклонён: каждый переход резолвится и проверяется заново", async () => {
    let hits = 0;
    const { port } = await listen((_request, response) => {
      hits += 1;
      response.writeHead(302, { location: "/next" });
      response.end();
    });
    let lookups = 0;
    const resolver: AddressResolver = async () => {
      lookups += 1;
      return lookups === 1
        ? [{ address: "127.0.0.1", family: 4 }]
        : [{ address: "169.254.169.254", family: 4 }];
    };
    const error = await safeRequest(`http://rebind.example:${port}/`, {
      resolve: resolver,
      checkAddress: allowLocal,
      timeoutMs: 500,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SafeFetchError);
    expect((error as SafeFetchError).code).toBe("blocked_address");
    expect((error as Error).message).toBe(BLOCKED_ADDRESS_MESSAGE);
    expect(lookups).toBe(2);
    expect(hits).toBe(1);
  });

  it("имя, которое сразу разрешается во внутренний адрес, отклонено до соединения", async () => {
    let hits = 0;
    const { port } = await listen((_request, response) => {
      hits += 1;
      response.writeHead(200);
      response.end("ok");
    });
    const error = await safeRequest(`http://internal.example:${port}/`, {
      resolve: localResolver("127.0.0.1"),
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SafeFetchError);
    expect((error as Error).message).toBe(BLOCKED_ADDRESS_MESSAGE);
    expect(hits).toBe(0);
  });

  it("не больше 5 редиректов: 5 проходят, 6-й отклоняется", async () => {
    const { port } = await listen((request, response) => {
      const match = /^\/r\/(\d+)$/.exec(request.url ?? "/");
      const left = Number(match?.[1] ?? "0");
      if (left > 0) {
        response.writeHead(302, { location: `/r/${left - 1}` });
        response.end();
        return;
      }
      response.writeHead(200);
      response.end("ok");
    });
    const ok = await safeRequest(`http://local.example:${port}/r/5`, {
      resolve: localResolver(),
      checkAddress: allowLocal,
    });
    expect(ok.status).toBe(200);
    expect(ok.body.toString()).toBe("ok");

    const error = await safeRequest(`http://local.example:${port}/r/6`, {
      resolve: localResolver(),
      checkAddress: allowLocal,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SafeFetchError);
    expect((error as SafeFetchError).code).toBe("too_many_redirects");
  });
});

describe("safeFetch: тело, таймаут, отмена, параллельные вызовы", () => {
  it("тело ответа читается не больше 64 КБ и обрезается", async () => {
    const { url } = await listen((_request, response) => {
      response.writeHead(200, { "content-type": "application/octet-stream" });
      response.end(Buffer.alloc(MAX_BODY_BYTES + 4096, 7));
    });
    const response = await safeRequest(`${url}/big`, {
      resolve: localResolver(),
      checkAddress: allowLocal,
    });
    expect(response.status).toBe(200);
    expect(response.body.length).toBe(MAX_BODY_BYTES);
    expect(response.body.every((byte) => byte === 7)).toBe(true);
  });

  it("пустое тело 204 читается как пустое", async () => {
    const { url } = await listen((_request, response) => {
      response.writeHead(204);
      response.end();
    });
    const response = await safeRequest(`${url}/empty`, {
      resolve: localResolver(),
      checkAddress: allowLocal,
    });
    expect(response.status).toBe(204);
    expect(response.body.length).toBe(0);
  });

  it("таймаут общий на всю цепочку: медленный редирект + зависший второй адрес укладываются в один срок", async () => {
    const { port } = await listen((request, response) => {
      if ((request.url ?? "/") === "/slow") {
        setTimeout(() => {
          response.writeHead(302, { location: "/hang" });
          response.end();
        }, 120);
        return;
      }
      response.on("close", () => {});
    });
    const started = Date.now();
    const error = await safeRequest(`http://local.example:${port}/slow`, {
      resolve: localResolver(),
      checkAddress: allowLocal,
      timeoutMs: 200,
    }).catch((caught: unknown) => caught);
    const elapsed = Date.now() - started;
    expect(error).toBeInstanceOf(SafeFetchError);
    expect((error as SafeFetchError).code).toBe("timeout");
    expect((error as Error).message).toMatch(/таймаут/);
    expect(elapsed).toBeLessThan(280);
  });

  it("внешний AbortSignal отменяет запрос", async () => {
    const { url } = await listen((_request, response) => {
      response.on("close", () => {});
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30);
    const started = Date.now();
    const error = await safeRequest(`${url}/hang`, {
      resolve: localResolver(),
      checkAddress: allowLocal,
      timeoutMs: 1000,
      signal: controller.signal,
    }).catch((caught: unknown) => caught);
    clearTimeout(timer);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe("AbortError");
    expect(Date.now() - started).toBeLessThan(900);
  });

  it("параллельные вызовы не делят состояние: каждый получает свой ответ", async () => {
    const { url } = await listen((request, response) => {
      const delay = (request.url ?? "") === "/slow" ? 40 : 0;
      setTimeout(() => {
        response.writeHead(200);
        response.end((request.url ?? "").slice(1));
      }, delay);
    });
    const [slow, fast] = await Promise.all([
      safeRequest(`${url}/slow`, { resolve: localResolver(), checkAddress: allowLocal }),
      safeRequest(`${url}/fast`, { resolve: localResolver(), checkAddress: allowLocal }),
    ]);
    expect(slow.body.toString()).toBe("slow");
    expect(fast.body.toString()).toBe("fast");
  });
});

describe("safeFetch: fetch-обёртка для вебхуков", () => {
  it("передаёт метод и тело, возвращает статус и тело ответа; 204 даёт пустое тело", async () => {
    const received: Array<{ method: string | undefined; body: string; contentType: string | undefined }> = [];
    const { url } = await listen((request, response) => {
      let body = "";
      request.on("data", (chunk: Buffer) => {
        body += chunk.toString();
      });
      request.on("end", () => {
        received.push({
          method: request.method,
          body,
          contentType: request.headers["content-type"],
        });
        if ((request.url ?? "") === "/empty") {
          response.writeHead(204);
          response.end();
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: true }));
      });
    });
    const response = await safeFetch(
      `${url}/hook`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Проверка" }),
      },
      { resolve: localResolver(), checkAddress: allowLocal, readBody: true },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(received[0]).toEqual({
      method: "POST",
      body: JSON.stringify({ title: "Проверка" }),
      contentType: "application/json",
    });

    const empty = await safeFetch(
      `${url}/empty`,
      { method: "POST", body: "x" },
      { resolve: localResolver(), checkAddress: allowLocal, readBody: true },
    );
    expect(empty.status).toBe(204);
    expect(empty.body).toBeNull();
  });

  it("вебхук не ждёт тело: 2xx с незакрывающимся телом резолвится по заголовкам", async () => {
    const { url } = await listen((_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write("поток");
      response.on("close", () => {});
    });
    const started = Date.now();
    const response = await safeFetch(
      `${url}/hook`,
      { method: "POST", body: "{}" },
      { resolve: localResolver(), checkAddress: allowLocal, timeoutMs: 1000 },
    );
    expect(response.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(500);
  });
});

describe("safeFetch: подключение в проверках сайтов и вебхуках", () => {
  it("probeSite отклоняет внутренний адрес с человеческим сообщением без IP", async () => {
    const result = await probeSite("http://127.0.0.1:1/");
    expect(result.ok).toBe(false);
    expect(result.status).toBeNull();
    expect(result.error).toBe(BLOCKED_ADDRESS_MESSAGE);
    expect(result.error).not.toContain("127.0.0.1");
  });

  it("sendTestAlert на внутренний вебхук возвращает безопасное сообщение без IP", async () => {
    const runtime = buildAlertRuntime({
      webhookUrl: "http://169.254.169.254/hook",
      publicUrl: "https://pult.example",
      smtp: null,
      mailTo: null,
    });
    const result = await sendTestAlert(runtime, new Date("2026-12-27T00:00:00.000Z"));
    expect(result).toEqual({ ok: false, error: BLOCKED_ADDRESS_MESSAGE });
    if (!result.ok) expect(result.error).not.toContain("169.254");
  });

  it("английский язык сообщений safeFetch/probeSite: коды те же, кириллицы нет", async () => {
    const hasCyrillic = (text: string) => /[а-яё]/i.test(text);
    const blocked = await safeRequest("http://127.0.0.1/", { locale: "en" }).catch(
      (caught: unknown) => caught,
    );
    expect(blocked).toBeInstanceOf(SafeFetchError);
    expect((blocked as SafeFetchError).code).toBe("blocked_address");
    expect((blocked as Error).message).toBe("This address is internal; Pult does not check it");
    expect(hasCyrillic((blocked as Error).message)).toBe(false);

    const invalid = await safeRequest("ftp://example.com/", { locale: "en" }).catch(
      (caught: unknown) => caught,
    );
    expect(invalid).toBeInstanceOf(SafeFetchError);
    expect((invalid as SafeFetchError).code).toBe("invalid_url");
    expect(hasCyrillic((invalid as Error).message)).toBe(false);

    const probed = await probeSite("http://127.0.0.1:1/", { locale: "en" });
    expect(probed.ok).toBe(false);
    expect(probed.error).toBe("This address is internal; Pult does not check it");
    expect(probed.error).not.toContain("127.0.0.1");

    const runtime = buildAlertRuntime({
      webhookUrl: "http://169.254.169.254/hook",
      publicUrl: "https://pult.example",
      smtp: null,
      mailTo: null,
    });
    const result = await sendTestAlert(runtime, new Date("2026-12-27T00:00:00.000Z"), "en", "en");
    expect(result).toEqual({
      ok: false,
      error: "This address is internal; Pult does not check it",
    });
  });
});
