import { expect, test } from "@playwright/test";

test.describe("Panel на телефоне", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("вторая шторка закрывается первой, Esc и кнопка возвращают фокус", async ({ page }) => {
    await page.goto("/panel-harness.html");
    const row = page.locator("#row-1");
    await row.click();
    await expect(page.locator(".sheet")).toHaveCount(1);
    await expect(page.locator(".sheet h2")).toHaveText("Ресурс");
    await expect(page.locator('[role="dialog"]')).toBeFocused();

    const nested = page.locator("#nested");
    await nested.click();
    await expect(page.locator(".sheet")).toHaveCount(2);
    await expect(page.locator(".sheet").last().locator("h2")).toHaveText("Правка");

    await page.locator(".sheet").last().getByRole("button", { name: "Закрыть" }).click();
    await expect(page.locator(".sheet")).toHaveCount(1);
    await expect(page.locator(".sheet h2")).toHaveText("Ресурс");
    await expect(nested).toBeFocused();

    await nested.click();
    await expect(page.locator(".sheet")).toHaveCount(2);
    await page.keyboard.press("Escape");
    await expect(page.locator(".sheet")).toHaveCount(1);
    await expect(nested).toBeFocused();

    await page.keyboard.press("Escape");
    await expect(page.locator(".sheet")).toHaveCount(0);
    await expect(row).toBeFocused();
  });

  test("«назад» браузера закрывает по одной и возвращает фокус на строку", async ({ page }) => {
    await page.goto("/panel-harness.html");
    const row = page.locator("#row-2");
    await row.click();
    await page.locator("#nested").click();
    await expect(page.locator(".sheet")).toHaveCount(2);

    await page.evaluate(() => history.back());
    await expect(page.locator(".sheet")).toHaveCount(1);
    await expect(page.locator(".sheet h2")).toHaveText("Ресурс");
    await expect(page.locator("#nested")).toBeFocused();

    await page.evaluate(() => history.back());
    await expect(page.locator(".sheet")).toHaveCount(0);
    await expect(row).toBeFocused();
  });

  test("два быстрых «назад» закрывают обе шторки и не уводят со страницы", async ({ page }) => {
    await page.goto("/panel-harness.html");
    const row = page.locator("#row-1");
    await row.click();
    await page.locator("#nested").click();
    await expect(page.locator(".sheet")).toHaveCount(2);

    await page.evaluate(async () => {
      history.back();
      await new Promise((resolve) => setTimeout(resolve, 30));
      history.back();
    });
    await expect(page.locator(".sheet")).toHaveCount(0);
    await expect(row).toBeFocused();
    expect(new URL(page.url()).pathname).toBe("/panel-harness.html");
  });

  test("двойной тап открывает одну шторку и не закрывает её", async ({ page }) => {
    await page.goto("/panel-harness.html");
    const row = page.locator("#row-1");
    await row.dblclick();
    await page.waitForTimeout(300);
    await expect(page.locator(".sheet")).toHaveCount(1);
    expect(
      typeof (await page.evaluate(
        () => (history.state as { pultPanel?: number } | null)?.pultPanel,
      )),
    ).toBe("number");

    await page.keyboard.press("Escape");
    await expect(page.locator(".sheet")).toHaveCount(0);
    await expect(row).toBeFocused();
  });

  test("«назад» → «вперёд» → «назад» закрывает оставшуюся шторку", async ({ page }) => {
    await page.goto("/panel-harness.html");
    const row = page.locator("#row-1");
    await row.click();
    await page.locator("#nested").click();
    await expect(page.locator(".sheet")).toHaveCount(2);

    await page.evaluate(() => history.back());
    await expect(page.locator(".sheet")).toHaveCount(1);

    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          window.addEventListener("popstate", () => resolve(), { once: true });
          history.forward();
        }),
    );
    await expect
      .poll(() =>
        page.evaluate(
          () => (history.state as { pultPanel?: number } | null)?.pultPanel ?? null,
        ),
      )
      .toBe(1);
    await expect(page.locator(".sheet")).toHaveCount(1);

    await page.evaluate(() => history.back());
    await expect(page.locator(".sheet")).toHaveCount(0);
    await expect(row).toBeFocused();
    expect(new URL(page.url()).pathname).toBe("/panel-harness.html");
  });

  test("смахивание вниз закрывает шторку", async ({ page }) => {
    await page.goto("/panel-harness.html");
    await page.locator("#row-1").click();
    await expect(page.locator(".sheet")).toHaveCount(1);
    const grab = page.locator(".sheet .grab");
    const box = await grab.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(195, box!.y + 10);
    await page.mouse.down();
    await page.mouse.move(195, box!.y + 200, { steps: 6 });
    await page.mouse.up();
    await expect(page.locator(".sheet")).toHaveCount(0);
    await expect(page.locator("#row-1")).toBeFocused();
  });

  test("фокус не выходит из верхней шторки по Tab", async ({ page }) => {
    await page.goto("/panel-harness.html");
    await page.locator("#row-1").click();
    await expect(page.locator(".sheet")).toHaveCount(1);
    await page.locator("#nested").click();
    await expect(page.locator(".sheet")).toHaveCount(2);
    for (let i = 0; i < 4; i += 1) {
      await page.keyboard.press("Tab");
      const insideTop = await page.evaluate(() => {
        const sheets = [...document.querySelectorAll(".sheet")];
        const top = sheets[sheets.length - 1];
        return !!top && top.contains(document.activeElement);
      });
      expect(insideTop).toBe(true);
    }
  });
});

test.describe("Panel на десктопе", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("дровер сбоку, вторая панель поверх первой, фокус возвращается", async ({ page }) => {
    await page.goto("/panel-harness.html");
    const row = page.locator("#row-1");
    await row.click();
    const panel = page.locator(".panel");
    await expect(panel).toHaveCount(1);
    await expect(panel.locator("h2")).toHaveText("Ресурс");
    await expect
      .poll(async () => {
        const box = await panel.boundingBox();
        return box ? [Math.round(box.width), Math.round(box.x + box.width)] : null;
      })
      .toEqual([460, 1440]);
    await expect(panel).toBeFocused();

    await page.locator("#nested").click();
    await expect(page.locator(".panel")).toHaveCount(2);
    await expect(page.locator(".panel:not([hidden])")).toHaveCount(1);
    await expect(page.locator(".panel:not([hidden]) h2")).toHaveText("Правка");
    await expect(page.locator(".panel[hidden]")).toHaveCount(1);
    await expect(page.locator(".panel[hidden]")).toHaveAttribute("inert", "");

    await page.keyboard.press("Escape");
    await expect(page.locator(".panel")).toHaveCount(1);
    await expect(page.locator(".panel:not([hidden]) h2")).toHaveText("Ресурс");
    await expect(page.locator("#nested")).toBeFocused();

    await page.keyboard.press("Escape");
    await expect(page.locator(".panel")).toHaveCount(0);
    await expect(row).toBeFocused();
  });

  test("двойной клик открывает один дровер и закрывается одним Esc", async ({ page }) => {
    await page.goto("/panel-harness.html");
    const row = page.locator("#row-1");
    await row.dblclick();
    await expect(page.locator(".panel")).toHaveCount(1);
    await expect(page.locator(".panel h2")).toHaveText("Ресурс");

    await page.keyboard.press("Escape");
    await expect(page.locator(".panel")).toHaveCount(0);
    await expect(row).toBeFocused();
  });
});
