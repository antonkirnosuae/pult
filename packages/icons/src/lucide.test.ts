import { createElement } from "react";
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ArrowTool, MousePointer, Redo, Share, Square, Trash, Undo } from "./lucide";

const markupIcons = { Square, Redo, Undo, Trash, Share, MousePointer, ArrowTool };

describe("иконки окна рисования", () => {
  it.each(Object.entries(markupIcons))("%s экспортируется и рисует svg", (_name, Icon) => {
    const { container } = render(createElement(Icon, { size: 16 }));

    expect(container.querySelector("svg")).toBeInTheDocument();
  });

  it("Square использует фирменный глиф square", () => {
    const { container } = render(createElement(Square));

    expect(container.querySelector("rect")).toHaveAttribute("rx", "3");
  });

  it("ArrowTool поворачивает arrow-up на 45 градусов", () => {
    const { container } = render(createElement(ArrowTool));
    const glyph = container.querySelector<SVGGElement>("g.ic-glyph");

    expect(glyph).toBeTruthy();
    expect(glyph!.style.transform).toBe("rotate(45deg)");
  });
});
