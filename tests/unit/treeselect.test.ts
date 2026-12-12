import { describe, expect, it } from "vitest";
import { rangeSelect } from "../../src/modules/treeselect";

const order = ["a", "b", "c", "d", "e"];

describe("file tree range selection", () => {
  it("takes everything between the anchor and the clicked row, both directions", () => {
    expect(rangeSelect(order, "b", "d")).toEqual(["b", "c", "d"]);
    expect(rangeSelect(order, "d", "b")).toEqual(["b", "c", "d"]);
  });

  it("a single row without an anchor, or a row outside the visible list", () => {
    expect(rangeSelect(order, null, "c")).toEqual(["c"]);
    expect(rangeSelect(order, "gone", "c")).toEqual(["c"]);
    expect(rangeSelect(order, "b", "gone")).toEqual([]);
  });
});
