import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { SPRING_HEAD_PATH, SpringHead } from "./spring-head";

describe("SpringHead", () => {
  it("draws the supplied head in the text colour, with the eyes as holes, hidden from screen readers", () => {
    const { container } = render(<SpringHead shape="tight" className="h-4 w-5" />);
    const svg = container.querySelector("svg")!;
    expect(svg.getAttribute("viewBox")).toBe("-160 -160 320 256");
    expect(svg.getAttribute("aria-hidden")).toBe("true");
    const path = svg.querySelector("path")!;
    expect(path.getAttribute("fill")).toBe("currentColor");
    expect(path.getAttribute("fill-rule")).toBe("evenodd");
    expect(path.getAttribute("d")).toBe(SPRING_HEAD_PATH);
    // The head is the first path of the brand mark: its outline arc, then the two eye circles, and nothing else.
    expect(SPRING_HEAD_PATH.startsWith("M -146.98 63.23 A 160 160 0 1 1 146.98 63.23 A 346 346 0 0 1 -146.98 63.23 Z")).toBe(true);
  });

  it("has a square shape for a square or round slot", () => {
    const { container } = render(<SpringHead shape="square" />);
    expect(container.querySelector("svg")!.getAttribute("viewBox")).toBe("-160 -192 320 320");
  });
});
