import { describe, expect, it } from "vitest";
import { newLife } from "../../src/modules/life";

describe("section life", () => {
  it("removes the listeners it registered, and can be disposed twice", () => {
    const target = new EventTarget();
    const seen: string[] = [];
    const life = newLife();
    const on = (e: Event) => seen.push(e.type);
    life.on(target, "a", on);
    life.on(target, "b", on);
    target.dispatchEvent(new Event("a"));

    life.dispose();
    life.dispose();
    target.dispatchEvent(new Event("a"));
    target.dispatchEvent(new Event("b"));

    expect(seen).toEqual(["a"]);
  });
});
