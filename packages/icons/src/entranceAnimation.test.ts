import { describe, it, expect } from "vitest";
import { canAnimateOnMount } from "./entranceAnimation";

describe("canAnimateOnMount", () => {
  const desktop = (q: string) => q === "(hover: hover) and (pointer: fine)";
  const touch = () => false;

  it("десктоп с мышью — анимация появления играет", () => {
    expect(canAnimateOnMount(desktop)).toBe(true);
  });

  // На телефоне иконка выезжает во время скролла — анимации толком не видно,
  // а стоит она построения SVG-маски и reflow на каждую иконку.
  it("тач-устройство — не играем", () => {
    expect(canAnimateOnMount(touch)).toBe(false);
  });

  // SSR и старые движки без matchMedia: анимация — украшение, при сомнении
  // выбираем дешёвый путь.
  it("matchMedia недоступен — не играем", () => {
    expect(canAnimateOnMount(null)).toBe(false);
  });
});
