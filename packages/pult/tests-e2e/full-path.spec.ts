import { expect, test, type Page } from "@playwright/test";
import { mockState } from "../src/web/dates/mockData";

const BASE_STATE = mockState("day");

type Routes = {
  state: ReturnType<typeof mockState>;
  authed: boolean;
  paidCalls: number;
  logoutCalls: number;
};

async function installRoutes(page: Page, initialAuthed = true): Promise<Routes> {
  const routes: Routes = {
    state: structuredClone(BASE_STATE),
    authed: initialAuthed,
    paidCalls: 0,
    logoutCalls: 0,
  };
  await page.route("**/api/state", async (route) => {
    if (!routes.authed) {
      await route.fulfill({ status: 401, contentType: "application/json", body: '{"error":"unauthorized"}' });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(routes.state),
    });
  });
  await page.route("**/api/load**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ range: "day", servers: {}, forecast: {} }),
    });
  });
  await page.route("**/auth/login", async (route) => {
    routes.authed = true;
    await route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: '<!doctype html><script>location.replace("/")</script>',
    });
  });
  await page.route("**/auth/logout", async (route) => {
    routes.logoutCalls += 1;
    routes.authed = false;
    await route.fulfill({ status: 204 });
  });
  await page.route("**/auth/me", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ name: "Илья" }),
    });
  });
  await page.route("**/api/resources/*/paid", async (route) => {
    if (route.request().method() !== "POST") {
      await route.fallback();
      return;
    }
    routes.paidCalls += 1;
    const url = new URL(route.request().url());
    const parts = url.pathname.split("/");
    const id = decodeURIComponent(parts[parts.length - 2] ?? "");
    routes.state = {
      ...routes.state,
      resources: routes.state.resources.map((resource) =>
        resource.id === id ? { ...resource, paidUntil: "2026-12-21" } : resource,
      ),
    };
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(routes.state),
    });
  });
  return routes;
}

async function openAuthed(page: Page, theme: "light" | "dark" = "light") {
  await page.addInitScript((nextTheme) => {
    localStorage.setItem("pult.theme", nextTheme);
    localStorage.setItem("pult.view", "time");
  }, theme);
  const routes = await installRoutes(page, true);
  await page.goto("/");
  await expect(page.locator(".axis")).toBeVisible();
  return routes;
}

async function clickView(page: Page, label: string) {
  const dock = page.locator("nav.dock");
  if (await dock.count()) {
    await dock.getByRole("button", { name: label, exact: true }).click();
  } else {
    await page.locator(".views").getByRole("button", { name: label, exact: true }).click();
  }
}

function collectConsoleErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(`console: ${message.text()}`);
  });
  page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
  return errors;
}

async function clippedLabels(page: Page, panelLeft: number | null): Promise<string[]> {
  return page.evaluate((panel) => {
    const scroll = document.querySelector<HTMLElement>(".scroll");
    if (!scroll) return [];
    const selector = [
      ".nm",
      ".cap",
      ".when2",
      ".fr",
      ".pr",
      ".nums span",
      ".li > span:first-child",
      ".pj b",
      ".mrow b",
      ".mrow span",
      ".md",
      ".dn",
      ".axis h2 > span",
      ".line span",
      ".top h1",
      ".more",
      ".rest button",
      ".rest h3 > span",
      ".wh > span",
      ".ldh .seg button",
    ].join(", ");
    const result: string[] = [];
    for (const el of [...scroll.querySelectorAll<HTMLElement>(selector)]) {
      const hasDirectText = [...el.childNodes].some(
        (node) => node.nodeType === Node.TEXT_NODE && (node.textContent ?? "").trim() !== "",
      );
      if (!hasDirectText) continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden") continue;
      const text = (el.textContent ?? "").trim().slice(0, 30);
      if (el.scrollWidth > el.clientWidth + 1 && cs.textOverflow !== "ellipsis") {
        result.push(`clip:${el.className}:${text}:${el.scrollWidth}>${el.clientWidth}`);
      }
      if (r.left < -1) {
        result.push(`left:${el.className}:${text}:${Math.round(r.left)}<0`);
      }
      if (panel !== null && r.right > panel + 1) {
        result.push(`panel:${el.className}:${text}:${Math.round(r.right)}>${Math.round(panel)}`);
      }
    }
    return result.slice(0, 20);
  }, panelLeft);
}

test.describe("путь целиком", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("вход → четыре вида → ресурс → «Оплачено» → «Ресурсы» → настройки → выход", async ({
    page,
  }) => {
    const errors = collectConsoleErrors(page);
    await page.addInitScript(() => {
      localStorage.setItem("pult.theme", "light");
      localStorage.setItem("pult.view", "time");
    });
    const routes = await installRoutes(page, true);
    await page.goto("/login");
    await expect(page.getByRole("button", { name: "Войти через Taskless" })).toBeVisible();
    await page.getByRole("button", { name: "Войти через Taskless" }).click();
    await expect(page.locator(".axis")).toBeVisible();
    expect(routes.authed).toBe(true);

    await clickView(page, "Связи");
    await expect(page.locator(".gr")).toBeVisible();
    await clickView(page, "Календарь");
    await expect(page.locator(".cgrid")).toBeVisible();
    await clickView(page, "Нагрузка");
    await expect(page.locator(".load-view")).toBeVisible();
    await clickView(page, "Сроки");
    await expect(page.locator(".axis")).toBeVisible();

    // Ресурс и «Оплачено».
    const row = page.locator(".row.pay", { hasText: "firstvds-main" }).first();
    await row.locator(".hit").click();
    const dialog = page.getByRole("dialog", { name: /firstvds-main/ });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Оплачено" }).click();
    await expect.poll(() => routes.paidCalls).toBe(1);
    await expect(dialog.getByRole("button", { name: /Оплачено до/ })).toBeDisabled();
    expect(await dialog.locator('[role="alert"]').count()).toBe(0);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);

    // «Ресурсы» и возврат в прежний вид.
    await page.getByRole("button", { name: /Ресурсы/ }).click();
    await expect(page.getByRole("heading", { name: /Ресурсы/ })).toBeVisible();
    await page.getByRole("button", { name: "Назад" }).click();
    await expect(page.locator(".axis")).toBeVisible();
    expect(new URL(page.url()).pathname).toBe("/");

    // Настройки и выход.
    await page.getByRole("button", { name: "Настройки" }).click();
    const settings = page.getByRole("dialog", { name: "Настройки" });
    await expect(settings).toBeVisible();
    await settings.getByRole("button", { name: "Тёмная" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await settings.getByRole("button", { name: "Выйти" }).click();
    await expect(page.getByRole("button", { name: "Войти через Taskless" })).toBeVisible();
    expect(routes.logoutCalls).toBe(1);
    expect(errors).toEqual([]);
  });
});

test.describe("путь целиком на телефоне 390", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("вход, четыре вида в нижнем доке, ресурс, «Оплачено», «Ресурсы», настройки, выход", async ({
    page,
  }) => {
    const errors = collectConsoleErrors(page);
    await page.addInitScript(() => {
      localStorage.setItem("pult.theme", "light");
      localStorage.setItem("pult.view", "time");
    });
    const routes = await installRoutes(page, true);
    await page.goto("/login");
    await expect(page.getByRole("button", { name: "Войти через Taskless" })).toBeVisible();
    await page.getByRole("button", { name: "Войти через Taskless" }).tap();
    await expect(page.locator(".axis")).toBeVisible();

    for (const [label, selector] of [
      ["Связи", ".mp"],
      ["Календарь", ".mini"],
      ["Нагрузка", ".load-view"],
      ["Сроки", ".axis"],
    ] as const) {
      await clickView(page, label);
      await expect(page.locator(selector)).toBeVisible();
      await expect(page.locator("nav.dock")).toBeVisible();
      // Последняя строка вида прокручивается выше переключателя.
      const last = await page.evaluate(() => {
        const scroll = document.querySelector<HTMLElement>(".scroll.main")!;
        scroll.scrollTop = scroll.scrollHeight;
        const dock = document.querySelector<HTMLElement>("nav.dock")!.getBoundingClientRect();
        const candidates = [
          ...scroll.querySelectorAll<HTMLElement>(
            ".row, .cr, .ph, .lr, .more, .tail > *",
          ),
        ].filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        const bottom = Math.max(...candidates.map((el) => el.getBoundingClientRect().bottom));
        return { bottom: Math.round(bottom), dockTop: Math.round(dock.top) };
      });
      expect(last.bottom).toBeLessThanOrEqual(last.dockTop + 1);
    }

    await page.locator(".row.pay .hit").first().tap();
    const sheet = page.getByRole("dialog");
    await expect(sheet).toBeVisible();
    await sheet.getByRole("button", { name: "Оплачено" }).tap();
    await expect.poll(() => routes.paidCalls).toBe(1);
    await expect(sheet.getByRole("button", { name: /Оплачено до/ })).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);

    await page.getByRole("button", { name: "Все ресурсы" }).tap();
    await expect(page.getByRole("heading", { name: /Ресурсы/ })).toBeVisible();
    const addBtn = await page.evaluate(() => {
      const top = document.querySelector<HTMLElement>(".all .top")!;
      const btn = top.querySelector<HTMLElement>("button.pill")!;
      const tr = top.getBoundingClientRect();
      const br = btn.getBoundingClientRect();
      return { rightGap: Math.round(tr.right - br.right), btnRight: Math.round(br.right) };
    });
    expect(addBtn.rightGap).toBeLessThanOrEqual(21);
    expect(addBtn.btnRight).toBeGreaterThanOrEqual(368);
    await page.getByRole("button", { name: "Назад" }).tap();
    await expect(page.locator(".axis")).toBeVisible();

    await page.getByRole("button", { name: "Настройки" }).tap();
    await expect(page.getByRole("dialog", { name: "Настройки" })).toBeVisible();
    await page.getByRole("dialog").getByRole("button", { name: "Выйти" }).tap();
    await expect(page.getByRole("button", { name: "Войти через Taskless" })).toBeVisible();
    expect(routes.logoutCalls).toBe(1);
    expect(errors).toEqual([]);
  });
});

test.describe("переезд строк и десять переключений", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("десять переключений вида подряд с паузой 50 мс не оставляют строк в воздухе", async ({
    page,
  }) => {
    await openAuthed(page);
    const labels = ["Связи", "Календарь", "Нагрузка", "Сроки"];
    for (let i = 0; i < 10; i += 1) {
      await clickView(page, labels[i % labels.length]!);
      await page.waitForTimeout(50);
    }
    await page.waitForTimeout(500);
    const finalPath = new URL(page.url()).pathname;

    const state = await page.evaluate(() => {
      const elements = [...document.querySelectorAll<HTMLElement>("[data-f]")];
      const keys = elements.map((el) => el.dataset.f);
      const flipAnimations = document
        .getAnimations()
        .filter((animation) => {
          const timing = animation.effect?.getTiming();
          return timing?.duration === 260 || timing?.duration === 220;
        });
      return {
        ghosts: document.querySelectorAll(".flip-ghost").length,
        flipAnimations: flipAnimations.length,
        total: keys.length,
        unique: new Set(keys).size,
        rows: Object.fromEntries(
          elements.map((el) => {
            const r = el.getBoundingClientRect();
            return [el.dataset.f!, [r.left, r.top, r.width, r.height].map((v) => Math.round(v * 10) / 10)];
          }),
        ),
      };
    });
    expect(state.ghosts).toBe(0);
    expect(state.flipAnimations).toBe(0);
    expect(state.total).toBe(state.unique);
    expect(state.total).toBeGreaterThan(0);

    // Сравниваем с чистой страницей на том же виде: каждая строка на своём месте.
    const fresh = await page.context().newPage();
    await fresh.addInitScript(() => {
      localStorage.setItem("pult.theme", "light");
      localStorage.setItem("pult.motion", "0");
    });
    await installRoutes(fresh, true);
    await fresh.goto(finalPath);
    await fresh.locator(finalPath === "/" ? ".axis" : finalPath === "/links" ? ".gr" : finalPath === "/calendar" ? ".cgrid" : ".load-view").waitFor();
    await fresh.waitForTimeout(150);
    const freshRows = await fresh.evaluate(() => {
      const elements = [...document.querySelectorAll<HTMLElement>("[data-f]")];
      return Object.fromEntries(
        elements.map((el) => {
          const r = el.getBoundingClientRect();
          return [el.dataset.f!, [r.left, r.top, r.width, r.height].map((v) => Math.round(v * 10) / 10)];
        }),
      );
    });
    await fresh.close();
    expect(Object.keys(state.rows).sort()).toEqual(Object.keys(freshRows).sort());
    for (const [key, rect] of Object.entries(state.rows)) {
      const expected = (freshRows as Record<string, number[]>)[key]!;
      for (let i = 0; i < 4; i += 1) {
        expect(Math.abs(rect[i]! - expected[i]!)).toBeLessThanOrEqual(0.6);
      }
    }
  });

  test("при prefers-reduced-motion вид меняется сразу", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openAuthed(page);
    await clickView(page, "Связи");
    await expect(page.locator(".gr")).toBeVisible();
    const state = await page.evaluate(() => ({
      ghosts: document.querySelectorAll(".flip-ghost").length,
      flipAnimations: document
        .getAnimations()
        .filter((animation) => {
          const timing = animation.effect?.getTiming();
          return timing?.duration === 260 || timing?.duration === 220;
        }).length,
    }));
    expect(state).toEqual({ ghosts: 0, flipAnimations: 0 });
  });

  test("замер кадра: в среднем не больше 4 мс, в «Нагрузке» цикл остановлен", async ({
    page,
  }) => {
    await page.addInitScript(() => {
      localStorage.setItem("pult.theme", "light");
      localStorage.setItem("pult.view", "time");
      localStorage.setItem("pult.motion", "1");
      (window as unknown as { __rafTimes: number[] }).__rafTimes = [];
      const original = window.requestAnimationFrame.bind(window);
      window.requestAnimationFrame = (callback) =>
        original((time) => {
          const start = performance.now();
          try {
            callback(time);
          } finally {
            const times = (window as unknown as { __rafTimes: number[] }).__rafTimes;
            if (times.length < 5000) times.push(performance.now() - start);
          }
        });
    });
    await installRoutes(page, true);
    await page.goto("/");
    await expect(page.locator(".axis")).toBeVisible();

    const measurements: Record<string, { samples: number; avgMs: number; maxMs: number }> = {};
    const project = test.info().project.name;
    for (const label of ["Сроки", "Связи", "Календарь"]) {
      if (label !== "Сроки") {
        await clickView(page, label);
      }
      await page.waitForTimeout(250);
      await page.evaluate(() => {
        const api = (window as unknown as {
          __pultStrand: { resetStrandStats: () => void };
        }).__pultStrand;
        api.resetStrandStats();
      });
      await page.waitForTimeout(1200);
      const result = await page.evaluate(() => {
        const api = (window as unknown as {
          __pultStrand: {
            getStrandStats: () => {
              samples: number;
              avgMs: number;
              maxMs: number;
              active: boolean;
            };
          };
        }).__pultStrand;
        const stats = api.getStrandStats();
        return {
          samples: stats.samples,
          avgMs: Number(stats.avgMs.toFixed(3)),
          maxMs: Number(stats.maxMs.toFixed(3)),
          active: stats.active,
        };
      });
      measurements[label] = result;
      console.log("frame timing", project, label, JSON.stringify(result));
      expect(result.samples).toBeGreaterThan(5);
      expect(result.active).toBe(true);
      if (project === "chromium") {
        expect(result.avgMs).toBeLessThanOrEqual(4);
      }
    }
    console.log("frame timings", JSON.stringify(measurements));

    await clickView(page, "Нагрузка");
    await expect(page.locator(".load-view")).toBeVisible();
    await page.waitForTimeout(300);
    expect(await page.locator("canvas.bg").count()).toBe(0);
    await page.evaluate(() => {
      (window as unknown as { __rafTimes: number[] }).__rafTimes.length = 0;
    });
    await page.waitForTimeout(700);
    const loadFrames = await page.evaluate(
      () => (window as unknown as { __rafTimes: number[] }).__rafTimes.length,
    );
    expect(loadFrames).toBe(0);
  });
});

test.describe("ширины 1280, 1366 и 1920 с панелью и без", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("«Разобраться»: имена целиком на 1280–1920, с панелью имя не лежит поверх полосы", async ({
    page,
  }) => {
    await openAuthed(page);
    const names = () =>
      page.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>(".past .row.bad")].flatMap((row) => {
          const name = row.querySelector<HTMLElement>(".nm")!;
          const bar = row.querySelector<HTMLElement>(".bar")!.getBoundingClientRect();
          const text = name.textContent ?? "";
          const problems: string[] = [];
          if (name.scrollWidth > name.clientWidth) problems.push(`обрезано: ${text}`);
          if (row.classList.contains("out") && name.getBoundingClientRect().right > bar.left + 1) {
            problems.push(`поверх полосы: ${text}`);
          }
          return problems;
        }),
      );
    for (const width of [1280, 1366, 1440, 1920]) {
      await page.setViewportSize({ width, height: 900 });
      await page.reload();
      await expect(page.locator(".past .row.bad").first()).toBeVisible();
      expect(await names(), `${width} без панели`).toEqual([]);
      await page.locator(".row.pay .hit").first().click();
      await expect(page.locator(".panel")).toBeVisible();
      await page.waitForTimeout(250);
      expect(await names(), `${width} с панелью`).toEqual([]);
    }
  });

  test("нет горизонтальной прокрутки, ничего не спрятано под панелью, 1920 занимает всю ширину", async ({
    page,
  }) => {
    await openAuthed(page);
    for (const width of [1280, 1366, 1920]) {
      await page.setViewportSize({ width, height: 900 });
      for (const [label, selector, rowSelector] of [
        ["Сроки", ".axis", ".row.pay .hit"],
        ["Связи", ".gr", ".grl button"],
        ["Календарь", ".cgrid", ".ci"],
        ["Нагрузка", ".load-view", ".lr .hit"],
      ] as const) {
        await clickView(page, label);
        await expect(page.locator(selector).first()).toBeVisible();
        await page.waitForTimeout(200);
        const noPanel = await page.evaluate(() => {
          const scroll = document.querySelector<HTMLElement>(".scroll")!;
          return {
            doc: document.documentElement.scrollWidth - window.innerWidth,
            scroll: scroll.scrollWidth - scroll.clientWidth,
            canvas: document.querySelector<HTMLCanvasElement>("canvas.bg")?.clientWidth ?? 0,
            scrollWidth: scroll.clientWidth,
          };
        });
        expect(noPanel.doc).toBeLessThanOrEqual(0);
        expect(noPanel.scroll).toBeLessThanOrEqual(1);
        expect(await clippedLabels(page, null)).toEqual([]);
        if (label !== "Нагрузка") {
          expect(noPanel.canvas).toBe(noPanel.scrollWidth);
        }
        if (label === "Нагрузка" && width <= 1366) {
          const columns = await page.evaluate(() => {
            const rows = [...document.querySelectorAll<HTMLElement>(".load .next .lr")];
            const nums = rows
              .map((lr) => {
                const hit = lr.querySelector<HTMLElement>(".hit")!.getBoundingClientRect();
                const n = lr.querySelector<HTMLElement>(".nums")?.getBoundingClientRect();
                return n ? { hitRight: Math.round(hit.right), numsRight: Math.round(n.right) } : null;
              })
              .filter(Boolean) as Array<{ hitRight: number; numsRight: number }>;
            return {
              over: nums.filter((item) => item.numsRight > item.hitRight + 1),
              spread:
                Math.max(...nums.map((item) => item.numsRight)) -
                Math.min(...nums.map((item) => item.numsRight)),
            };
          });
          expect(columns.over).toEqual([]);
          expect(columns.spread).toBeLessThanOrEqual(1);
        }
        if (width === 1920) {
          const fill = await page.evaluate(() => {
            const selectors = [".next", ".gr", ".cgrid", ".load-view .next"];
            const rights = selectors.flatMap((sel) =>
              [...document.querySelectorAll<HTMLElement>(sel)].map((el) =>
                Math.round(el.getBoundingClientRect().right),
              ),
            );
            return Math.max(0, ...rights);
          });
          expect(fill).toBeGreaterThanOrEqual(width - 80);
        }

        const row = page.locator(rowSelector).first();
        if ((await row.count()) > 0) {
          await row.click();
          await expect(page.locator(".panel")).toBeVisible();
          await page.waitForTimeout(150);
          const panel = await page.evaluate(() => {
            const scroll = document.querySelector<HTMLElement>(".scroll")!;
            const panelEl = document.querySelector<HTMLElement>(".panel")!;
            const panelLeft = panelEl.getBoundingClientRect().left;
            const over: string[] = [];
            scroll
              .querySelectorAll<HTMLElement>(
                "[data-f], .ci, .cr, .row, .grl button, .pj, .lr, .ph, .md",
              )
              .forEach((el) => {
                const r = el.getBoundingClientRect();
                if (r.width > 0 && r.height > 0 && r.right > panelLeft + 1) {
                  over.push(`${el.className}:${Math.round(r.right)}>${Math.round(panelLeft)}`);
                }
              });
            return {
              doc: document.documentElement.scrollWidth - window.innerWidth,
              scroll: scroll.scrollWidth - scroll.clientWidth,
              over: over.slice(0, 5),
              panelLeft,
            };
          });
          expect(panel.doc).toBeLessThanOrEqual(0);
          expect(panel.scroll).toBeLessThanOrEqual(1);
          expect(panel.over).toEqual([]);
          expect(await clippedLabels(page, panel.panelLeft)).toEqual([]);

          if (label === "Нагрузка" && width <= 1366) {
            const layout = await page.evaluate(() => {
              const past = document.querySelector<HTMLElement>(".load .past")!;
              const next = document.querySelector<HTMLElement>(".load .next")!;
              const panelLeft = document.querySelector<HTMLElement>(".panel")!.getBoundingClientRect().left;
              return {
                pastWidth: past.getBoundingClientRect().width,
                gap: panelLeft - next.getBoundingClientRect().right,
              };
            });
            expect(layout.pastWidth).toBeLessThanOrEqual(360.5);
            expect(layout.gap).toBeGreaterThanOrEqual(15.5);
          }

          if (label === "Сроки" && width === 1280) {
            const names = await page.evaluate(() =>
              [...document.querySelectorAll<HTMLElement>(".time .row .nm")]
                .filter((el) => ["Копия Ансамблиста", "Hunt-gaming-laptop"].includes(el.textContent ?? ""))
                .map((el) => ({
                  text: el.textContent,
                  scrollW: el.scrollWidth,
                  clientW: el.clientWidth,
                })),
            );
            expect(names).toHaveLength(2);
            for (const name of names) {
              expect(name.scrollW, `имя «${name.text}» должно помещаться целиком`).toBeLessThanOrEqual(
                name.clientW + 1,
              );
            }
          }

          if (label === "Связи" && width === 1280) {
            const links = await page.evaluate(() => ({
              caps: [...document.querySelectorAll<HTMLElement>(".grl .cap")].map(
                (el) => getComputedStyle(el).display,
              ),
              name: (() => {
                const el = [...document.querySelectorAll<HTMLElement>(".grl .nm")].find(
                  (node) => node.textContent === "firstvds-main",
                )!;
                return { scrollW: el.scrollWidth, clientW: el.clientWidth };
              })(),
            }));
            expect(links.caps.every((display) => display === "none")).toBe(true);
            expect(links.name.scrollW).toBeLessThanOrEqual(links.name.clientW + 1);
          }
          await page.keyboard.press("Escape");
          await expect(page.locator(".panel")).toHaveCount(0);
        }
      }
    }
  });
});

test.describe("клавиатура", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("до всего можно дойти, фокус виден", async ({ page }) => {
    await openAuthed(page);
    const seen = new Set<string>();
    const checkFocus = async () => {
      const info = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        if (!el) return null;
        const style = getComputedStyle(el);
        const label =
          el.getAttribute("aria-label") ||
          el.textContent?.replace(/\s+/g, " ").trim().slice(0, 40) ||
          el.tagName;
        return {
          label,
          tag: el.tagName,
          outlineStyle: style.outlineStyle,
          outlineWidth: parseFloat(style.outlineWidth) || 0,
          visible:
            (style.outlineStyle !== "none" && parseFloat(style.outlineWidth) > 0) ||
            style.boxShadow !== "none",
        };
      });
      if (info) {
        seen.add(info.label);
        expect(info.visible, `фокус не виден на ${info.tag} ${info.label}`).toBe(true);
      }
    };

    for (let i = 0; i < 25; i += 1) {
      await page.keyboard.press("Tab");
      await checkFocus();
    }
    for (const label of ["Сроки", "Связи", "Календарь", "Нагрузка", "Настройки"]) {
      expect([...seen].some((item) => item.includes(label))).toBe(true);
    }

    // Панель ресурса: до кнопок и закрытия можно дойти с клавиатуры.
    await page.locator(".row.pay .hit").first().focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog")).toBeVisible();
    const panelSeen = new Set<string>();
    for (let i = 0; i < 40; i += 1) {
      await page.keyboard.press("Tab");
      await checkFocus();
      const label = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        return el?.getAttribute("aria-label") || el?.textContent?.trim() || "";
      });
      panelSeen.add(label);
    }
    for (const label of ["Оплачено", "Изменить", "Убрать", "Закрыть"]) {
      expect([...panelSeen].some((item) => item.includes(label))).toBe(true);
    }
  });
});
