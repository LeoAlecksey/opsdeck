import { describe, expect, it } from "vitest";
import { fmtDuration } from "../../src/modules/blocks";

describe("формат длительности команды", () => {
  it("переносит округленные секунды в минуты", () => {
    expect(fmtDuration(119499)).toBe("1 мин 59 с");
    expect(fmtDuration(119500)).toBe("2 мин 0 с");
    expect(fmtDuration(119600)).toBe("2 мин 0 с");
    expect(fmtDuration(119960)).toBe("2 мин 0 с");
    expect(fmtDuration(119999)).toBe("2 мин 0 с");
    expect(fmtDuration(120000)).toBe("2 мин 0 с");
    expect(fmtDuration(659800)).toBe("11 мин 0 с");
    expect(fmtDuration(3599500)).toBe("60 мин 0 с");
  });

  it("сохраняет прежний формат в остальных случаях", () => {
    expect(fmtDuration()).toBe("");
    expect(fmtDuration(-1)).toBe("-1 мс");
    expect(fmtDuration(0)).toBe("0 мс");
    expect(fmtDuration(999)).toBe("999 мс");
    expect(fmtDuration(1000)).toBe("1.0 с");
    expect(fmtDuration(12345)).toBe("12.3 с");
    expect(fmtDuration(59999)).toBe("60.0 с");
    expect(fmtDuration(60000)).toBe("1 мин 0 с");
    expect(fmtDuration(60499)).toBe("1 мин 0 с");
    expect(fmtDuration(60500)).toBe("1 мин 1 с");
    expect(fmtDuration(90000)).toBe("1 мин 30 с");
    expect(fmtDuration(3600000)).toBe("60 мин 0 с");
    expect(fmtDuration(7321000)).toBe("122 мин 1 с");
  });
});
