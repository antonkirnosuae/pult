import { describe, it, expect } from "vitest";
import { resolveIconRender } from "./TasklessIcon";

// rocket не входит в SOLID_BY_DEFAULT, phone — входит (звонки сплошные по умолчанию).
describe("resolveIconRender", () => {
  it("маппит стиль в variant/solid (без инстансных пропов)", () => {
    expect(resolveIconRender("full", undefined, undefined, "rocket")).toEqual({ variant: "D", solid: false });
    expect(resolveIconRender("single", undefined, undefined, "rocket")).toEqual({ variant: "C", solid: false });
    expect(resolveIconRender("solid", undefined, undefined, "rocket")).toEqual({ variant: "D", solid: true });
  });

  it("инстансный variant важнее стиля", () => {
    expect(resolveIconRender("full", "A", undefined, "rocket").variant).toBe("A");
    expect(resolveIconRender("solid", "B", undefined, "rocket").variant).toBe("B");
  });

  it("инстансный solid важнее стиля", () => {
    expect(resolveIconRender("solid", undefined, false, "rocket").solid).toBe(false);
    expect(resolveIconRender("full", undefined, true, "rocket").solid).toBe(true);
  });

  it("для не-solid стиля solid падает на SOLID_BY_DEFAULT", () => {
    expect(resolveIconRender("full", undefined, undefined, "phone").solid).toBe(true);
    expect(resolveIconRender("single", undefined, undefined, "phone").solid).toBe(true);
    expect(resolveIconRender("full", undefined, undefined, "rocket").solid).toBe(false);
  });
});
