import { describe, expect, it } from "vitest";
import { RowsCache } from "../../src/modules/k8s-rows";

describe("rows cache", () => {
  it("filters and sorts once while neither the data nor the view changed", () => {
    const cache = new RowsCache<number>();
    const items = [3, 2, 1];
    let builds = 0;
    const build = () => { builds++; return [...items].sort(); };

    const first = cache.get(items, "q=|sort=0|dir=1", build);
    const again = cache.get(items, "q=|sort=0|dir=1", build);
    expect(again).toBe(first);
    expect(builds).toBe(1);
  });

  it("rebuilds when a filter or the sort changes", () => {
    const cache = new RowsCache<number>();
    const items = [3, 2, 1];
    let builds = 0;
    const build = () => { builds++; return [...items].sort(); };

    cache.get(items, "q=|sort=0|dir=1", build);
    cache.get(items, "q=2|sort=0|dir=1", build);
    cache.get(items, "q=2|sort=1|dir=-1", build);
    expect(builds).toBe(3);
  });

  it("a watch batch replaces the array, so the rows are rebuilt", () => {
    const cache = new RowsCache<number>();
    const items = [3, 2, 1];
    let builds = 0;
    const build = () => { builds++; return [...items].sort(); };

    cache.get(items, "same", build);
    // apply/delete/reset always assign a new array, never mutate the old one in place
    cache.get([...items], "same", build);
    expect(builds).toBe(2);
  });
});
