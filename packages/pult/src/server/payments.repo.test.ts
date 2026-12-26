import { describe, expect, it } from "vitest";
import { resourceSchema, type Resource } from "../contract/index.js";
import { applyAutoPayments, listPayments } from "./payments.repo.js";
import { buildAlertRuntime, runAlertTick, type AlertPayload } from "./alerts.js";
import { openDb } from "./db.js";
import { getResource, upsertResource } from "./resources.repo.js";
import { upsertCheck } from "./telemetry.repo.js";

const NOW = new Date("2026-11-18T10:00:00.000Z");

function domainResource(id: string, paidUntil = "2026-11-17"): Resource {
  return resourceSchema.parse({
    id,
    kind: "domain",
    name: `${id}.ru`,
    price: 2000,
    currency: "RUB",
    period: "year",
    paidUntil,
    payment: "auto",
    ownership: "own",
  });
}

function serverResource(id: string, paidUntil = "2026-11-17"): Resource {
  return resourceSchema.parse({
    id,
    kind: "server",
    name: id,
    price: 2989,
    currency: "RUB",
    period: "month",
    paidUntil,
    payment: "auto",
    ownership: "own",
  });
}

function domainCheck(id: string, resourceId: string, lastSuccessAt: string | null) {
  return {
    id,
    kind: "domain" as const,
    target: `${resourceId}.ru`,
    resourceId,
    lastSuccessAt,
    lastErrorAt: lastSuccessAt === null ? "2026-11-18T09:00:00.000Z" : null,
    lastError: lastSuccessAt === null ? "whois: срок не найден" : null,
    manual: false,
  };
}

function acceptedFetch() {
  const accepted: AlertPayload[] = [];
  const fn = (async (_input: string | URL | Request, init?: RequestInit) => {
    accepted.push(JSON.parse(String(init?.body)) as AlertPayload);
    return { status: 204 } as Response;
  }) as typeof fetch;
  return { fn, accepted };
}

describe("server/payments: домен с успешной проверкой не оплачивается автоматически", () => {
  it("просроченный домен с успешным whois не сдвигается, записи в payments нет, тревога «Оплата просрочена» создаётся", async () => {
    const db = openDb(":memory:");
    upsertResource(db, domainResource("site"));
    upsertCheck(db, domainCheck("domain:site", "site", "2026-11-18T09:00:00.000Z"));

    expect(applyAutoPayments(db, NOW)).toBe(0);
    expect(getResource(db, "site")?.paidUntil).toBe("2026-11-17");
    expect(listPayments(db)).toEqual([]);

    const fetchState = acceptedFetch();
    const runtime = buildAlertRuntime(
      { webhookUrl: "https://hooks.taskless.invalid/hook", publicUrl: "https://pult.example", smtp: null, mailTo: null },
      { fetch: fetchState.fn, mailer: null },
    );
    await runAlertTick(db, NOW, runtime);
    expect(getResource(db, "site")?.paidUntil).toBe("2026-11-17");
    expect(listPayments(db)).toEqual([]);
    expect(fetchState.accepted.map((payload) => payload.title)).toContain("Оплата просрочена");
    db.close();
  });

  it("домен без успешной проверки и сервер сдвигаются как раньше", () => {
    const db = openDb(":memory:");
    upsertResource(db, domainResource("no-check"));
    upsertResource(db, domainResource("failed-check"));
    upsertCheck(db, domainCheck("domain:failed-check", "failed-check", null));
    upsertResource(db, serverResource("srv"));

    expect(applyAutoPayments(db, NOW)).toBe(3);
    expect(getResource(db, "no-check")?.paidUntil).toBe("2027-11-17");
    expect(getResource(db, "failed-check")?.paidUntil).toBe("2027-11-17");
    expect(getResource(db, "srv")?.paidUntil).toBe("2026-12-17");
    expect(listPayments(db).map((payment) => payment.resourceId).sort()).toEqual([
      "failed-check",
      "no-check",
      "srv",
    ]);
    expect(listPayments(db).every((payment) => payment.source === "auto")).toBe(true);
    db.close();
  });
});
