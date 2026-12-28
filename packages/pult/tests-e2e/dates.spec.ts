import { expect, test, type Page } from "@playwright/test";
import { mockState, type MockKind } from "../src/web/dates/mockData";

const INSTALL_COMMAND =
  "curl -fsSL https://pult.test/probe/pult-probe.sh | sh -s -- https://pult.test token";

async function openState(
  page: Page,
  state: ReturnType<typeof mockState>,
  theme: "light" | "dark" = "light",
): Promise<void> {
  await page.addInitScript((nextTheme) => {
    localStorage.setItem("pult.theme", nextTheme);
    localStorage.setItem("pult.view", "time");
  }, theme);
  await page.route("**/api/state", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(state),
    });
  });
  await page.route("**/api/resources", async (route) => {
    if (route.request().method() !== "POST") {
      await route.continue();
      return;
    }
    const body = (route.request().postDataJSON() ?? {}) as { kind?: string; name?: string };
    await route.fulfill({
      status: 201,
      contentType: "application/json",
      body: JSON.stringify({
        id: "new-resource",
        kind: body.kind ?? "server",
        name: body.name ?? "Сервер",
      }),
    });
  });
  await page.route("**/api/resources/*/builder-key", async (route) => {
    await route.fulfill({
      status: 201,
      contentType: "application/json",
      body: JSON.stringify({ installCommand: INSTALL_COMMAND }),
    });
  });
  await page.goto("/");
  await expect(page.locator(".axis, .connect-landing .lgd, .connect-flow.s1 .fb")).toBeVisible();
}

async function openKind(page: Page, kind: MockKind, theme: "light" | "dark" = "light") {
  await openState(page, mockState(kind), theme);
}

test.describe("вид «Сроки»: наведение и клавиатура", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("при наведении строка не сдвигается и не меняет ширину, вместо срока дата", async ({
    page,
  }) => {
    await openKind(page, "day");
    const row = page.locator(".row.pay", { hasText: "firstvds-main" }).first();
    const hit = row.locator(".hit");
    const before = await row.boundingBox();
    expect(before).not.toBeNull();

    const visibleWhen = async () =>
      hit.locator(".wh > span").evaluateAll((spans) =>
        spans
          .filter((span) => getComputedStyle(span).visibility === "visible")
          .map((span) => span.textContent)
          .join(""),
      );
    expect(await visibleWhen()).toMatch(/через 3\sдня/);

    await hit.hover();
    expect(await visibleWhen()).toContain("21");
    expect(await visibleWhen()).toContain("суббота");
    const during = await row.boundingBox();
    expect(during).not.toBeNull();
    expect(Math.abs(during!.x - before!.x)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(during!.y - before!.y)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(during!.width - before!.width)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(during!.height - before!.height)).toBeLessThanOrEqual(0.5);
  });

  test("с клавиатуры срок тоже показывает дату, строка не сдвигается", async ({ page }) => {
    await openKind(page, "day");
    const row = page.locator(".row.pay", { hasText: "firstvds-main" }).first();
    const hit = row.locator(".hit");
    const before = await row.boundingBox();

    await page.getByRole("button", { name: "Сроки" }).focus();
    let focused = false;
    for (let i = 0; i < 60; i += 1) {
      await page.keyboard.press("Tab");
      const text = await page.evaluate(() => document.activeElement?.textContent ?? "");
      if (text.includes("firstvds-main") && text.includes("2")) {
        focused = true;
        break;
      }
    }
    expect(focused).toBe(true);
    const visible = await hit.locator(".wh > span").evaluateAll((spans) =>
      spans
        .filter((span) => getComputedStyle(span).visibility === "visible")
        .map((span) => span.textContent)
        .join(""),
    );
    expect(visible).toContain("суббота");
    const after = await row.boundingBox();
    expect(Math.abs(after!.y - before!.y)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(after!.width - before!.width)).toBeLessThanOrEqual(0.5);
  });
});

const LONG_NAME = "очень-длинное-имя-ресурса-из-40-знаков";

function renameResource(
  state: ReturnType<typeof mockState>,
  oldName: string,
  newName: string,
  renameId = false,
): ReturnType<typeof mockState> {
  const target = state.resources.find((resource) => resource.name === oldName)!;
  const nextId = renameId ? newName : target.id;
  return {
    ...state,
    resources: state.resources.map((resource) =>
      resource.id === target.id ? { ...resource, id: nextId, name: newName } : resource,
    ),
    measurements: state.measurements.map((measurement) =>
      measurement.resourceId === target.id ? { ...measurement, resourceId: nextId } : measurement,
    ),
    checks: state.checks.map((check) =>
      check.resourceId === target.id ? { ...check, resourceId: nextId } : check,
    ),
    incidents: state.incidents.map((incident) =>
      incident.resourceId === target.id ? { ...incident, resourceId: nextId } : incident,
    ),
  };
}

const widthScenarios: Array<{ name: string; state: ReturnType<typeof mockState> }> = [
  { name: "day: имя 40 знаков на крупной строке", state: renameResource(mockState("day"), "firstvds-main", LONG_NAME, true) },
  { name: "day: имя 40 знаков на обычной строке оплаты", state: renameResource(mockState("day"), "proxyness-zrh", LONG_NAME, true) },
  { name: "bad: имя 40 знаков у лежащего сервера", state: renameResource(mockState("bad"), "firstvds-main", LONG_NAME) },
  { name: "bad: полный горизонт", state: mockState("bad") },
  { name: "many: недельные полосы до 30 дней", state: mockState("many") },
];

test.describe("вид «Сроки»: ширины и длинное имя", () => {
  for (const width of [320, 390, 701, 768, 950, 1024, 1440, 1920]) {
    test(`нет горизонтальной прокрутки и наездов на ${width} px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.addInitScript(() => {
        localStorage.setItem("pult.theme", "light");
        localStorage.setItem("pult.view", "time");
      });
      let current = widthScenarios[0]!.state;
      await page.route("**/api/state", async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(current),
        });
      });
      await page.route("**/api/resources", async (route) => {
        if (route.request().method() !== "POST") {
          await route.continue();
          return;
        }
        const body = (route.request().postDataJSON() ?? {}) as { kind?: string; name?: string };
        await route.fulfill({
          status: 201,
          contentType: "application/json",
          body: JSON.stringify({
            id: "new-resource",
            kind: body.kind ?? "server",
            name: body.name ?? "Сервер",
          }),
        });
      });
      await page.route("**/api/resources/*/builder-key", async (route) => {
        await route.fulfill({
          status: 201,
          contentType: "application/json",
          body: JSON.stringify({ installCommand: INSTALL_COMMAND }),
        });
      });

      for (const scenario of widthScenarios) {
        current = scenario.state;
        await page.goto("/");
        await expect(page.locator(".axis")).toBeVisible();

        const metrics = await page.evaluate(() => {
          const scroll = document.querySelector<HTMLElement>(".scroll")!;
          const doc = document.documentElement;
          const issues: string[] = [];
          if (doc.scrollWidth > window.innerWidth + 1) {
            issues.push(`document scrollWidth ${doc.scrollWidth} > ${window.innerWidth}`);
          }
          if (scroll.scrollWidth > scroll.clientWidth + 1) {
            issues.push(`scroll scrollWidth ${scroll.scrollWidth} > ${scroll.clientWidth}`);
          }
          const nodes = [...document.querySelectorAll<HTMLElement>(".row .nm, .row .when2, .row .pr, .row .cap")];
          for (const node of nodes) {
            const rect = node.getBoundingClientRect();
            if (rect.width === 0 || rect.height === 0) continue;
            if (rect.right > window.innerWidth + 1 || rect.left < -1) {
              issues.push(`${node.className} «${node.textContent}» вне экрана: ${rect.left}..${rect.right}`);
            }
            if (node.scrollWidth > node.clientWidth + 1) {
              const style = getComputedStyle(node);
              if (style.textOverflow !== "ellipsis" && style.whiteSpace !== "normal") {
                issues.push(`${node.className} «${node.textContent}» обрезан без многоточия`);
              }
            }
          }
          for (const row of document.querySelectorAll<HTMLElement>(".row")) {
            const parts = [...row.querySelectorAll<HTMLElement>(".nm, .when2, .pr, .cap")].filter(
              (node) => node.getBoundingClientRect().width > 0,
            );
            for (let i = 0; i < parts.length; i += 1) {
              for (let j = i + 1; j < parts.length; j += 1) {
                const a = parts[i]!.getBoundingClientRect();
                const b = parts[j]!.getBoundingClientRect();
                const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
                const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
                if (overlapX > 1 && overlapY > 1) {
                  issues.push(
                    `${row.className}: «${parts[i]!.textContent}» и «${parts[j]!.textContent}» наезжают`,
                  );
                }
              }
            }
          }
          return issues;
        });
        expect(metrics, scenario.name).toEqual([]);
        if (scenario.state.resources.some((resource) => resource.name === LONG_NAME)) {
          await expect(page.locator(".row .nm", { hasText: LONG_NAME }).first()).toBeVisible();
        }
      }
    });
  }
});

test.describe("вид «Сроки»: состояния", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("пусто, тихий, плохой и много: ключевые тексты и раскрытие недели", async ({ page }) => {
    await openKind(page, "empty");
    await expect(page.getByRole("heading", { name: "Пока пусто" })).toBeVisible();
    await page.getByRole("button", { name: "Добавить самому" }).click();
    await expect(page.getByRole("heading", { name: "Добавить" })).toBeVisible();
    await page.getByRole("button", { name: "Получить команду" }).click();
    await expect(page.getByText(INSTALL_COMMAND)).toBeVisible();

    await page.unroute("**/api/state");
    await page.route("**/api/state", (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(mockState("quiet")) }),
    );
    await page.reload();
    await expect(page.getByRole("heading", { name: "Всё работает" })).toBeVisible();

    await page.unroute("**/api/state");
    await page.route("**/api/state", (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(mockState("bad")) }),
    );
    await page.reload();
    await expect(page.locator(".row.bad.big.down")).toContainText("firstvds-main");
    await expect(page.locator(".fell li")).toHaveCount(4);

    await page.unroute("**/api/state");
    await page.route("**/api/state", (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(mockState("many")) }),
    );
    await page.reload();
    const week = page.locator(".row.pay.week .hit").first();
    await expect(week).toHaveAttribute("aria-expanded", "false");
    await week.click();
    await expect(week).toHaveAttribute("aria-expanded", "true");
    await expect(page.locator(".row.pay.week + .row.pay, .row.pay.week ~ .row.pay")).not.toHaveCount(0);
  });
});

test.describe("вид «Сроки»: панель и телефон", () => {
  test("открытая панель сжимает полосы, имена и сроки остаются видны", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openKind(page, "day");
    const row = page.locator(".row.pay", { hasText: "firstvds-main" }).first();
    const before = await row.boundingBox();
    await row.locator(".hit").click();
    await expect(page.locator(".panel")).toBeVisible();
    await expect(page.locator(".scroll")).toHaveClass(/compact/);
    await expect(page.locator(".row.pay.big .nm")).toBeVisible();
    await expect(page.locator(".row.pay.big .nm")).toHaveText("firstvds-main");
    await expect(page.locator(".row.pay.big .when2")).toBeVisible();
    const after = await row.boundingBox();
    expect(after!.width).toBeLessThan(before!.width - 100);
  });

  test("на 1024 открытая панель не перекрывает имена, сроки и цены", async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 900 });
    await openKind(page, "day");
    const row = page.locator(".row.pay", { hasText: "firstvds-main" }).first();
    const hit = row.locator(".hit");
    const centerHitsRow = await hit.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const top = document.elementFromPoint(
        (box.left + box.right) / 2,
        (box.top + box.bottom) / 2,
      );
      return top === element || element.contains(top);
    });
    expect(centerHitsRow).toBe(true);
    await hit.click();
    const panel = page.locator(".panel");
    await expect(panel).toBeVisible();
    await expect
      .poll(async () => {
        const box = await panel.boundingBox();
        return box ? Math.round(box.x + box.width) : null;
      })
      .toBe(1024);
    await expect
      .poll(async () => {
        const box = await panel.boundingBox();
        return box ? Math.round(box.x) : null;
      })
      .toBe(564);
    const metrics = await page.evaluate(() => {
      const panelBox = document.querySelector<HTMLElement>(".panel")!.getBoundingClientRect();
      const nodes = [
        ...document.querySelectorAll<HTMLElement>(".row .nm, .row .when2, .row .pr"),
      ];
      const scroll = document.querySelector<HTMLElement>(".scroll")!;
      return {
        panelLeft: panelBox.left,
        parts: nodes
          .map((node) => {
            const box = node.getBoundingClientRect();
            return { left: box.left, right: box.right, width: box.width };
          })
          .filter((part) => part.width > 0),
        overflow: scroll.scrollWidth - scroll.clientWidth,
      };
    });
    expect(metrics.overflow).toBeLessThanOrEqual(1);
    for (const part of metrics.parts) {
      expect(part.width).toBeGreaterThan(0);
      expect(part.left).toBeGreaterThanOrEqual(-1);
      expect(part.right).toBeLessThanOrEqual(metrics.panelLeft + 1);
    }
  });

  test("на телефоне дата срока видна в шторке, а полоса «сегодня» своя", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openKind(page, "day");
    await expect(page.locator(".band")).toHaveText("18\u00a0ноября");
    await expect(page.locator(".line")).toHaveCount(0);
    await page.locator(".row.pay", { hasText: "firstvds-main" }).first().locator(".hit").click();
    await expect(page.locator(".sheet")).toBeVisible();
    await expect(page.locator(".sheet")).toContainText("21\u00a0ноября, суббота");
  });
});
