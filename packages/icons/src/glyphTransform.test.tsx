// TAS-734: поворот глифа не должен жить в том же svg.style.transform, которым
// распоряжаются анимации появления. ArrowDown — это перевёрнутая ArrowUp, и
// prep() на маунте стирал ей поворот: на телефоне стрелка смотрела вниз, а на
// десктопе (где анимации включены) — вверх.
import { describe, it, expect, beforeAll } from "vitest";
import { render, waitFor } from "@testing-library/react";
import { TasklessIcon } from "./TasklessIcon";

// Анимации гейтятся настоящим hover'ом, и CAN_ANIMATE в lucide.tsx считается
// ОДИН раз на модуль — поэтому matchMedia подменяем до его импорта.
function mockHoverDevice() {
  window.matchMedia = ((query: string) => ({
    matches: /hover: hover/.test(query),
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

mockHoverDevice();
const { ArrowDown, ArrowUp } = await import("./lucide");

beforeAll(mockHoverDevice);

function mount(node: React.ReactElement) {
  const { container } = render(node);
  return container.querySelector("svg")!;
}

describe("поворот глифа переживает анимацию появления", () => {
  it("ArrowDown после маунта с анимацией остаётся перевёрнутой", () => {
    const svg = mount(<ArrowDown size={16} />);

    // Анимация действительно отработала: режим draw строит маску появления.
    expect(svg.querySelector("mask[id^='rev-']")).toBeTruthy();

    const glyph = svg.querySelector<SVGGElement>("g.ic-glyph");
    expect(glyph).toBeTruthy();
    expect(glyph!.style.transform).toBe("rotate(180deg)");
    // Центр вращения — 12,12 исходного бокса 24×24. Абсолютом, а не `center`:
    // при зуме вьюбокс начинается не с нуля (`0.9 0.9 22.2 22.2` для size-3), а
    // reference box у transform-box: view-box лежит в начале координат вьюбокса,
    // так что `center` дал бы (12-inset) и увёл глиф на 2*inset вверх-влево.
    expect(glyph!.style.transformOrigin).toBe("12px 12px");
    expect(svg.getAttribute("viewBox")).not.toMatch(/^0 0 /);
    expect(glyph!.querySelector("g.ic-body")).toBeTruthy();
    // На самом svg поворота нет — эта поверхность принадлежит анимации.
    expect(svg.style.transform).toBe("");
  });

  it("ArrowUp не поворачивается вовсе (лишней группы нет)", () => {
    const svg = mount(<ArrowUp size={16} />);
    expect(svg.querySelector("g.ic-glyph")).toBeNull();
    expect(svg.querySelector("g.ic-body")).toBeTruthy();
    expect(svg.style.transform).toBe("");
  });

  it("режим spin крутит svg и не теряет поворот глифа", async () => {
    const svg = mount(
      <TasklessIcon name="arrow-up" size={16} glyphTransform="rotate(180deg)" animate animationMode="spin" spinDeg={90} />
    );
    const glyph = svg.querySelector<SVGGElement>("g.ic-glyph")!;

    // prep(): иконка отведена назад на -90°, поворот глифа при этом на месте.
    expect(svg.style.transform).toBe("rotate(-90deg)");
    expect(glyph.style.transform).toBe("rotate(180deg)");

    // play(): докрутилась до нуля — и снова не ценой поворота глифа.
    await waitFor(() => expect(svg.style.transform).toBe("rotate(0deg)"));
    expect(svg.style.transition).toContain("transform");
    expect(glyph.style.transform).toBe("rotate(180deg)");
  });

  it("чужой инлайновый transform подготовка появления не стирает", () => {
    const svg = mount(<TasklessIcon name="arrow-up" size={16} animate style={{ transform: "rotate(45deg)" }} />);
    expect(svg.style.transform).toBe("rotate(45deg)");
  });
});
