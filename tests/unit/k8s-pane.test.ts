import { describe, expect, it } from "vitest";
import { clampDrawerHeight } from "../../src/modules/k8s-pane";

describe("kubernetes drawer height", () => {
  it("keeps the drawer between the minimum and the space left for the list", () => {
    expect(clampDrawerHeight(300, 900)).toBe(300);
    expect(clampDrawerHeight(40, 900)).toBe(120);
    expect(clampDrawerHeight(800, 900)).toBe(740);
  });

  it("uses the minimum when the window is too small or the value is not finite", () => {
    expect(clampDrawerHeight(300, 200)).toBe(120);
    expect(clampDrawerHeight(Number.NaN, 900)).toBe(120);
    expect(clampDrawerHeight(300.4, 900)).toBe(300);
  });
});
