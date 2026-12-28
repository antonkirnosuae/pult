import { EventEmitter } from "node:events";
import net from "node:net";
import { domainToASCII } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { resourceSchema, type Resource } from "../../contract/index.js";
import { openDb } from "../db.js";
import { getResource, upsertResource } from "../resources.repo.js";
import { listChecks } from "../telemetry.repo.js";
import { localizeCheckError } from "../localize.js";
import { fetchRdap, fetchWhois, RU_WHOIS_HOST } from "./network.js";
import { ChecksRunner, domainTargetFor, normalizeDomain } from "./runner.js";

const TASKLESS_WHOIS = "% TCI Whois Service. Terms of use:\n% https://tcinet.ru/documents/whois_ru_rf.pdf (in Russian)\n% https://tcinet.ru/documents/whois_su.pdf (in Russian)\n\ndomain:        TASKLESS.RU\nnserver:       ns1.rsnx.ru.\nnserver:       ns2.rsnx.ru.\nstate:         REGISTERED, DELEGATED, VERIFIED\nperson:        Private Person\nregistrar:     RU-CENTER-RU\nadmin-contact: https://www.nic.ru/whois\ncreated:       2026-05-21T19:46:15Z\npaid-till:     2027-05-21T19:46:15Z\nfree-date:     2027-06-21\nsource:        TCI\n\nLast updated on 2026-12-25T22:53:01Z\n\n";

const ANSAMBLIST_WHOIS = "% TCI Whois Service. Terms of use:\n% https://tcinet.ru/documents/whois_ru_rf.pdf (in Russian)\n% https://tcinet.ru/documents/whois_su.pdf (in Russian)\n\ndomain:        ANSAMBLIST.RU\nnserver:       ns1.reg.ru.\nnserver:       ns2.reg.ru.\nstate:         REGISTERED, DELEGATED, VERIFIED\nperson:        Private Person\nregistrar:     REGRU-RU\nadmin-contact: http://www.reg.ru/whois/admin_contact\ncreated:       2025-05-13T13:27:55Z\npaid-till:     2027-05-13T13:27:55Z\nfree-date:     2027-06-13\nsource:        TCI\n\nLast updated on 2026-12-25T22:53:01Z\n\n";

const SMUROV_RDAP = "{\"objectClassName\":\"domain\",\"handle\":\"1352740472_DOMAIN_COM-VRSN\",\"ldhName\":\"SMUROV.COM\",\"links\":[{\"value\":\"https:\\/\\/rdap.verisign.com\\/com\\/v1\\/domain\\/smurov.com\",\"rel\":\"self\",\"href\":\"https:\\/\\/rdap.verisign.com\\/com\\/v1\\/domain\\/smurov.com\",\"type\":\"application\\/rdap+json\"},{\"value\":\"https:\\/\\/rdap.verisign.com\\/com\\/v1\\/domain\\/smurov.com\",\"rel\":\"related\",\"href\":\"https:\\/\\/rdap.nic.ru\\/domain\\/SMUROV.COM\",\"type\":\"application\\/rdap+json\"}],\"status\":[\"client transfer prohibited\"],\"entities\":[{\"objectClassName\":\"entity\",\"handle\":\"463\",\"roles\":[\"registrar\"],\"links\":[{\"href\":\"http:\\/\\/nic.ru\",\"type\":\"text\\/html\",\"value\":\"https:\\/\\/rdap.nic.ru\\/\",\"rel\":\"about\"}],\"publicIds\":[{\"type\":\"IANA Registrar ID\",\"identifier\":\"463\"}],\"vcardArray\":[\"vcard\",[[\"version\",{},\"text\",\"4.0\"],[\"fn\",{},\"text\",\"Regional Network Information Center, JSC dba RU-CENTER\"]]],\"entities\":[{\"objectClassName\":\"entity\",\"roles\":[\"abuse\"],\"vcardArray\":[\"vcard\",[[\"version\",{},\"text\",\"4.0\"],[\"fn\",{},\"text\",\"\"],[\"tel\",{\"type\":\"voice\"},\"uri\",\"tel:+74950091333\"],[\"email\",{},\"text\",\"tld-abuse@nic.ru\"]]]}]}],\"events\":[{\"eventAction\":\"registration\",\"eventDate\":\"2007-12-11T09:09:42Z\"},{\"eventAction\":\"expiration\",\"eventDate\":\"2027-12-11T09:09:42Z\"},{\"eventAction\":\"last changed\",\"eventDate\":\"2026-12-07T18:17:16Z\"},{\"eventAction\":\"last update of RDAP database\",\"eventDate\":\"2026-12-25T22:54:10Z\"}],\"secureDNS\":{\"delegationSigned\":false},\"nameservers\":[{\"objectClassName\":\"nameserver\",\"ldhName\":\"NS1.TIMEWEB.RU\"},{\"objectClassName\":\"nameserver\",\"ldhName\":\"NS2.TIMEWEB.RU\"},{\"objectClassName\":\"nameserver\",\"ldhName\":\"NS3.TIMEWEB.ORG\"},{\"objectClassName\":\"nameserver\",\"ldhName\":\"NS4.TIMEWEB.ORG\"}],\"rdapConformance\":[\"rdap_level_0\",\"icann_rdap_technical_implementation_guide_1\",\"icann_rdap_response_profile_1\"],\"notices\":[{\"title\":\"Terms of Service\",\"description\":[\"Service subject to Terms of Use.\"],\"links\":[{\"href\":\"https:\\/\\/www.verisign.com\\/domain-names\\/registration-data-access-protocol\\/terms-service\\/index.xhtml\",\"type\":\"text\\/html\",\"value\":\"https:\\/\\/rdap.verisign.com\\/com\\/v1\\/domain\\/smurov.com\",\"rel\":\"terms-of-service\"}]},{\"title\":\"Status Codes\",\"description\":[\"For more information on domain status codes, please visit https:\\/\\/icann.org\\/epp\"],\"links\":[{\"href\":\"https:\\/\\/icann.org\\/epp\",\"type\":\"text\\/html\",\"value\":\"https:\\/\\/rdap.verisign.com\\/com\\/v1\\/domain\\/smurov.com\",\"rel\":\"glossary\"}]},{\"title\":\"RDDS Inaccuracy Complaint Form\",\"description\":[\"URL of the ICANN RDDS Inaccuracy Complaint Form: https:\\/\\/icann.org\\/wicf\"],\"links\":[{\"href\":\"https:\\/\\/icann.org\\/wicf\",\"type\":\"text\\/html\",\"value\":\"https:\\/\\/rdap.verisign.com\\/com\\/v1\\/domain\\/smurov.com\",\"rel\":\"help\"}]}]}";

const NOW = new Date("2026-12-26T12:00:00.000Z");

function domainResource(
  id: string,
  name: string,
  paidUntil = "2026-11-01",
  siteUrl = "https://" + name,
): Resource {
  return resourceSchema.parse({
    id,
    kind: "domain",
    name,
    price: 200,
    currency: "RUB",
    period: "year",
    paidUntil,
    payment: "auto",
    ownership: "own",
    siteUrl,
  });
}

describe("checks/domain: сроки доменов", () => {
  it("разбор записанных ответов обновляет «оплачен до» для taskless.ru, ansamblist.ru и smurov.com", async () => {
    const db = openDb(":memory:");
    const resources = [
      domainResource("taskless", "taskless.ru"),
      domainResource("ansamblist", "ansamblist.ru"),
      domainResource("smurov", "smurov.com"),
    ];
    for (const resource of resources) upsertResource(db, resource);

    const whois = new Map([
      ["taskless.ru", TASKLESS_WHOIS],
      ["ansamblist.ru", ANSAMBLIST_WHOIS],
    ]);
    const runner = new ChecksRunner({
      db,
      now: () => NOW,
      fetchWhois: async (domain) => whois.get(domain) ?? "",
      fetchRdap: async () => JSON.parse(SMUROV_RDAP) as unknown,
    });

    for (const resource of resources) {
      const outcome = await runner.checkDomain(resource);
      expect(outcome).toMatchObject({ skipped: false, ok: true });
    }

    expect(getResource(db, "taskless")?.paidUntil).toBe("2027-05-21");
    expect(getResource(db, "ansamblist")?.paidUntil).toBe("2027-05-13");
    expect(getResource(db, "smurov")?.paidUntil).toBe("2027-12-11");

    const checks = listChecks(db).filter((check) => check.kind === "domain");
    expect(checks).toHaveLength(3);
    for (const check of checks) {
      expect(check.lastSuccessAt).toBe(NOW.toISOString());
      expect(check.checkedAt).toBe(NOW.toISOString());
      expect(check.consecutiveFailures ?? 0).toBe(0);
    }
    db.close();
  });

  it("мусор вместо ответа whois: срок не изменился, ошибка и время записаны, процесс жив", async () => {
    const db = openDb(":memory:");
    const resource = domainResource("taskless", "taskless.ru", "2026-11-01");
    upsertResource(db, resource);
    const runner = new ChecksRunner({
      db,
      now: () => NOW,
      fetchWhois: async () => "полный мусор вместо ответа whois, paid-till: сломано",
      fetchRdap: async () => ({}),
    });

    const first = await runner.checkDomain(resource);
    expect(first).toMatchObject({ skipped: false, ok: false });
    expect(getResource(db, "taskless")?.paidUntil).toBe("2026-11-01");
    const check = listChecks(db).find((item) => item.kind === "domain");
    expect(check).toBeDefined();
    expect(check?.lastError).toContain("whois");
    expect(check?.lastErrorAt).toBe(NOW.toISOString());
    expect(check?.checkedAt).toBe(NOW.toISOString());
    expect(check?.consecutiveFailures).toBe(1);

    // Процесс жив: повторный запуск не бросает и снова не трогает дату.
    const later = new Date(NOW.getTime() + 60_000);
    const second = await new ChecksRunner({
      db,
      now: () => later,
      fetchWhois: async () => "опять мусор",
    }).checkDomain(getResource(db, "taskless")!);
    expect(second).toMatchObject({ skipped: false, ok: false });
    expect(getResource(db, "taskless")?.paidUntil).toBe("2026-11-01");
    const after = listChecks(db).find((item) => item.kind === "domain");
    expect(after?.lastErrorAt).toBe(later.toISOString());
    expect(after?.consecutiveFailures).toBe(2);
    db.close();
  });

  it("обрыв whois и мусор RDAP оставляют прежний срок и пишут ошибку", async () => {
    const db = openDb(":memory:");
    upsertResource(db, domainResource("taskless", "taskless.ru", "2026-11-01"));
    upsertResource(db, domainResource("smurov", "smurov.com", "2026-12-01"));
    const runner = new ChecksRunner({
      db,
      now: () => NOW,
      fetchWhois: async () => {
        throw new Error("whois: соединение оборвано");
      },
      fetchRdap: async () => "<html>не json</html>",
    });

    const ru = await runner.checkDomain(getResource(db, "taskless")!);
    const com = await runner.checkDomain(getResource(db, "smurov")!);
    expect(ru).toMatchObject({ skipped: false, ok: false });
    expect(com).toMatchObject({ skipped: false, ok: false });
    expect(getResource(db, "taskless")?.paidUntil).toBe("2026-11-01");
    expect(getResource(db, "smurov")?.paidUntil).toBe("2026-12-01");
    const errors = listChecks(db).map((check) => check.lastError ?? "");
    expect(errors.some((text) => text.includes("соединение оборвано"))).toBe(true);
    expect(errors.some((text) => text.includes("RDAP"))).toBe(true);
    db.close();
  });

  it("цель проверки домена берётся из имени ресурса, а не из чужого или www siteUrl", async () => {
    const db = openDb(":memory:");
    const taskless = domainResource("taskless", "taskless.ru", "2026-11-01", "https://www.taskless.ru");
    const old = domainResource("old", "old.ru", "2026-11-01", "https://taskless.ru");
    upsertResource(db, taskless);
    upsertResource(db, old);
    const asked: string[] = [];
    const runner = new ChecksRunner({
      db,
      now: () => NOW,
      fetchWhois: async (domain) => {
        asked.push(domain);
        return domain === "old.ru"
          ? "domain: OLD.RU\npaid-till: 2028-01-01T00:00:00Z\n"
          : TASKLESS_WHOIS;
      },
      fetchRdap: async () => ({}),
    });

    expect(domainTargetFor(taskless)).toBe("taskless.ru");
    expect(domainTargetFor(old)).toBe("old.ru");

    const tasklessOutcome = await runner.checkDomain(taskless);
    const oldOutcome = await runner.checkDomain(old);
    expect(tasklessOutcome).toMatchObject({ skipped: false, ok: true, paidUntil: "2027-05-21" });
    expect(oldOutcome).toMatchObject({ skipped: false, ok: true, paidUntil: "2028-01-01" });
    expect(asked).toEqual(["taskless.ru", "old.ru"]);
    expect(getResource(db, "taskless")?.paidUntil).toBe("2027-05-21");
    expect(getResource(db, "old")?.paidUntil).toBe("2028-01-01");
    db.close();
  });

  it("зоны .ru, .su и .рф идут в whois TCI, кириллическое имя переводится в punycode", async () => {
    const db = openDb(":memory:");
    const ru = domainResource("ru", "example.ru");
    const su = domainResource("su", "example.su");
    const rf = domainResource("rf", "пример.рф", "2026-11-01", "https://xn--e1afmkfd.xn--p1ai");
    for (const resource of [ru, su, rf]) upsertResource(db, resource);
    const askedWhois: string[] = [];
    const askedRdap: string[] = [];
    const runner = new ChecksRunner({
      db,
      now: () => NOW,
      fetchWhois: async (domain) => {
        askedWhois.push(domain);
        return `domain: ${domain.toUpperCase()}\npaid-till: 2027-05-21T19:46:15Z\n`;
      },
      fetchRdap: async (domain) => {
        askedRdap.push(domain);
        return {};
      },
    });
    try {
      expect(domainTargetFor(rf)).toBe("xn--e1afmkfd.xn--p1ai");
      expect(normalizeDomain("https://пример.рф/путь")).toBe("xn--e1afmkfd.xn--p1ai");
      expect(normalizeDomain("пример.рф")).toBe(domainToASCII("пример.рф"));
      for (const resource of [ru, su, rf]) {
        expect(await runner.checkDomain(resource)).toMatchObject({ skipped: false, ok: true });
      }
      expect(askedWhois).toEqual(["example.ru", "example.su", "xn--e1afmkfd.xn--p1ai"]);
      expect(askedRdap).toEqual([]);
      expect(getResource(db, "rf")?.paidUntil).toBe("2027-05-21");
    } finally {
      db.close();
    }
  });

  it("whois-запрос по умолчанию уходит на whois.tcinet.ru:43 с punycode именем", async () => {
    expect(RU_WHOIS_HOST).toBe("whois.tcinet.ru");
    const connections: Array<{ host: unknown; port: unknown; written: string }> = [];
    const spy = vi.spyOn(net, "createConnection").mockImplementation(((options: unknown) => {
      const socket = new EventEmitter() as EventEmitter & {
        setEncoding: (encoding: string) => void;
        write: (chunk: string) => boolean;
        destroy: () => void;
      };
      const record = {
        host: (options as { host?: unknown }).host,
        port: (options as { port?: unknown }).port,
        written: "",
      };
      connections.push(record);
      socket.setEncoding = () => {};
      socket.write = (chunk: string) => {
        record.written += chunk;
        return true;
      };
      socket.destroy = () => {};
      queueMicrotask(() => {
        socket.emit("connect");
        socket.emit("end");
      });
      return socket;
    }) as unknown as typeof net.createConnection);
    try {
      for (const domain of ["example.ru", "example.su", domainToASCII("пример.рф")!]) {
        await expect(fetchWhois(domain)).resolves.toBe("");
      }
      expect(connections.map((item) => item.host)).toEqual([
        "whois.tcinet.ru",
        "whois.tcinet.ru",
        "whois.tcinet.ru",
      ]);
      expect(connections.map((item) => item.port)).toEqual([43, 43, 43]);
      expect(connections.map((item) => item.written.trim())).toEqual([
        "example.ru",
        "example.su",
        "xn--e1afmkfd.xn--p1ai",
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  it("fetchRdap представляется pult-check/1.0, иначе rdap.org отвечает 403", async () => {
    const originalFetch = globalThis.fetch;
    const calls: Array<{ input: string; init: RequestInit | undefined }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ input: String(input), init });
      return new Response(
        JSON.stringify({ events: [{ eventAction: "expiration", eventDate: "2027-12-11T09:09:42Z" }] }),
        { status: 200, headers: { "content-type": "application/rdap+json" } },
      );
    }) as typeof fetch;
    try {
      const data = await fetchRdap("smurov.com", 1000);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.input).toBe("https://rdap.org/domain/smurov.com");
      const headers = calls[0]!.init?.headers as Record<string, string>;
      expect(headers.accept).toBe("application/rdap+json");
      expect(headers["user-agent"]).toBe("pult-check/1.0");
      expect(data).toMatchObject({
        events: [{ eventAction: "expiration", eventDate: "2027-12-11T09:09:42Z" }],
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("ошибка RDAP со строчным префиксом rdap: и таймаут whois сохраняются без дубля и переводятся на английский", async () => {
    const db = openDb(":memory:");
    const ru = domainResource("taskless", "taskless.ru", "2026-11-01");
    const com = domainResource("smurov", "smurov.com", "2026-12-01");
    upsertResource(db, ru);
    upsertResource(db, com);
    const runner = new ChecksRunner({
      db,
      now: () => NOW,
      fetchWhois: async () => {
        throw new Error("whois: таймаут 10000 мс");
      },
      fetchRdap: async () => {
        throw new Error("RDAP ответил HTTP 403");
      },
    });
    await runner.checkDomain(ru);
    await runner.checkDomain(com);
    const checks = listChecks(db);
    const whoisError = checks.find((check) => check.kind === "domain" && check.target === "taskless.ru")?.lastError;
    const rdapError = checks.find((check) => check.kind === "domain" && check.target === "smurov.com")?.lastError;
    expect(whoisError).toBe("whois: таймаут 10000 мс");
    expect(rdapError).toBe("rdap: RDAP ответил HTTP 403");
    expect(localizeCheckError(whoisError, "en")).toBe("whois: timed out after 10000 ms");
    expect(localizeCheckError(rdapError, "en")).toBe("rdap: RDAP responded HTTP 403");
    expect(localizeCheckError(whoisError, "en")).not.toMatch(/[а-яё]/i);
    expect(localizeCheckError(rdapError, "en")).not.toMatch(/[а-яё]/i);
    db.close();
  });

  it("тот же домен не проверяется повторно, пока идёт прежний запрос", async () => {
    const db = openDb(":memory:");
    const resource = domainResource("taskless", "taskless.ru", "2026-11-01");
    upsertResource(db, resource);
    let calls = 0;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runner = new ChecksRunner({
      db,
      now: () => NOW,
      fetchWhois: async () => {
        calls += 1;
        await gate;
        return TASKLESS_WHOIS;
      },
    });

    const firstPromise = runner.checkDomain(resource);
    while (calls === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    const secondPromise = runner.checkDomain(resource);
    let second;
    try {
      second = await Promise.race([
        secondPromise,
        new Promise<never>((_resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("второй запуск не пропущен")), 250);
          timer.unref?.();
        }),
      ]);
    } finally {
      release!();
    }
    const first = await firstPromise;
    expect(second).toEqual({ skipped: true });
    expect(calls).toBe(1);
    expect(first).toMatchObject({ skipped: false, ok: true, paidUntil: "2027-05-21" });
    expect(calls).toBe(1);
    db.close();
  });
});
