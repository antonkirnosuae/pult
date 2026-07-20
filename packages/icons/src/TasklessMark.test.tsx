import { describe, it, expect } from "vitest";
import { render } from "@testing-library/react";
import { TasklessMark } from "./TasklessMark";

describe("TasklessMark", () => {
  it("renders an aria-hidden svg", () => {
    const { container } = render(<TasklessMark />);
    const svg = container.querySelector("svg");
    expect(svg).toBeInTheDocument();
    expect(svg).toHaveAttribute("aria-hidden", "true");
  });

  it("applies the size to width and height (default 16)", () => {
    const { container } = render(<TasklessMark />);
    const svg = container.querySelector("svg")!;
    expect(svg).toHaveAttribute("width", "16");
    expect(svg).toHaveAttribute("height", "16");
  });

  it("applies a custom size", () => {
    const { container } = render(<TasklessMark size={32} />);
    const svg = container.querySelector("svg")!;
    expect(svg).toHaveAttribute("width", "32");
    expect(svg).toHaveAttribute("height", "32");
  });

  it("applies className to the svg", () => {
    const { container } = render(<TasklessMark className="x" />);
    expect(container.querySelector("svg")).toHaveClass("x");
  });
});
