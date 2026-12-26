import { expect, test, type Page } from "@playwright/test";

async function linePixelNear(
  page: Page,
  kind: "resource" | "project",
  id: string,
): Promise<boolean> {
  return page.evaluate(
    ({ kind, id }) => {
      const scroll = document.querySelector<HTMLElement>(".scroll")!;
      const canvas = document.querySelector<HTMLCanvasElement>("canvas.bg")!;
      const ctx = canvas.getContext("2d");
      if (!ctx) return false;
      const origin = scroll.getBoundingClientRect();
      const k = origin.width / scroll.offsetWidth || 1;
      const gsp = document.querySelector<HTMLElement>(".gsp")!.getBoundingClientRect();
      const target =
        kind === "resource"
          ? document.querySelector<HTMLElement>(`[data-link-row="${CSS.escape(id)}"]`)!
          : document.querySelector<HTMLElement>(`[data-link-project="${CSS.escape(id)}"]`)!;
      const rect = target.getBoundingClientRect();
      const y =
        ((rect.top + rect.bottom) / 2 - origin.top) / k + scroll.scrollTop;
      const x =
        kind === "resource"
          ? (gsp.left - origin.left) / k + scroll.scrollLeft + 4
          : (rect.right - origin.left) / k + scroll.scrollLeft + 18;
      const ratioX = canvas.width / canvas.clientWidth;
      const ratioY = canvas.height / canvas.clientHeight;
      const px = Math.round(x * ratioX);
      const py = Math.round(y * ratioY);
      const radiusY = Math.round(12 * ratioY);
      const width = Math.max(2, Math.round(8 * ratioX));
      const data = ctx.getImageData(
        Math.max(0, px - width),
        Math.max(0, py - radiusY),
        width * 2,
        radiusY * 2,
      ).data;
      for (let i = 3; i < data.length; i += 4) {
        if (data[i]! > 0) return true;
      }
      return false;
    },
    { kind, id },
  );
}

test.describe("вид «Связи» в браузере", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("40 ресурсов, 20 проектов: линии у строк после прокрутки и resize, один цикл кадров", async ({
    page,
  }) => {
    await page.goto("/links-harness.html?state=stress&resources=40&projects=20");
    await expect(page.locator(".grl button")).toHaveCount(40);
    await expect(page.locator(".pj")).toHaveCount(20);
    await expect
      .poll(() =>
        page.evaluate(() => {
          const host = window as unknown as {
            __pultLinksHarness?: { getStrandStats: () => { visible: number; paints: number } };
          };
          return host.__pultLinksHarness?.getStrandStats().paints ?? 0;
        }),
      )
      .toBeGreaterThan(0);

    expect(await page.locator("canvas.bg").count()).toBe(1);
    const stats = await page.evaluate(() => {
      const host = window as unknown as {
        __pultLinksHarness: {
          getStrandStats: () => { registered: number; active: boolean; frames: number };
        };
      };
      return host.__pultLinksHarness.getStrandStats();
    });
    expect(stats.registered).toBe(1);
    expect(stats.active).toBe(true);

    expect(await linePixelNear(page, "resource", "r1")).toBe(true);
    expect(await linePixelNear(page, "project", "p1")).toBe(true);

    // Прокрутка: строки уезжают, холст едет вместе с содержимым, концы
    // линий остаются у своих строк.
    await page.locator(".scroll").evaluate((element) => {
      element.scrollTop = 420;
    });
    await page.waitForTimeout(120);
    expect(
      await page.locator(".scroll").evaluate((element) => element.scrollTop),
    ).toBeGreaterThan(300);
    expect(await linePixelNear(page, "resource", "r18")).toBe(true);
    expect(await linePixelNear(page, "project", "p9")).toBe(true);

    // Смена ширины окна: геометрия пересчитывается, концы на новых местах.
    await page.setViewportSize({ width: 1100, height: 900 });
    await expect
      .poll(() =>
        page.evaluate(() => {
          const scroll = document.querySelector<HTMLElement>(".scroll")!;
          const canvas = document.querySelector<HTMLCanvasElement>("canvas.bg")!;
          return Math.abs(canvas.clientWidth - scroll.clientWidth);
        }),
      )
      .toBeLessThanOrEqual(1);
    await page.waitForTimeout(120);
    expect(await linePixelNear(page, "resource", "r3")).toBe(true);
    expect(await linePixelNear(page, "project", "p2")).toBe(true);
  });

  test("телефон: раскладка считается от числа общих ресурсов, без горизонтальной прокрутки", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const noOverflow = () =>
      page.evaluate(() => {
        const scroll = document.querySelector<HTMLElement>(".scroll")!;
        return (
          document.documentElement.scrollWidth <= window.innerWidth &&
          scroll.scrollWidth <= scroll.clientWidth + 1
        );
      });

    await page.goto("/links-harness.html?frame=links");
    await expect(page.locator(".mcol")).toHaveCount(4);
    await expect(page.locator(".mrow")).toHaveCount(7);
    expect(await noOverflow()).toBe(true);

    // Два общих ресурса: колонки и отступ строк — 96 px, а не 192 px.
    await page.goto("/links-harness.html?state=stress&resources=6&projects=20");
    await expect(page.locator(".mcol")).toHaveCount(2);
    expect(await page.locator(".mh").evaluate((element) => element.getBoundingClientRect().width)).toBe(96);
    expect(
      await page.locator(".mrows").evaluate((element) => getComputedStyle(element).marginRight),
    ).toBe("-96px");
    expect(await noOverflow()).toBe(true);

    // Четырнадцать общих ресурсов (стресс 40/20): колонки сжимаются в ширину экрана.
    await page.goto("/links-harness.html?state=stress&resources=40&projects=20");
    await expect(page.locator(".mcol")).toHaveCount(14);
    expect(await noOverflow()).toBe(true);
    expect(
      await page.locator(".mh").evaluate((element) => {
        const mp = element.closest<HTMLElement>(".mp")!;
        const style = getComputedStyle(mp);
        const available =
          mp.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
        return element.getBoundingClientRect().width <= available + 1;
      }),
    ).toBe(true);
  });
});
