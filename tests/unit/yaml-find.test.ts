import { describe, expect, it } from "vitest";
import { findMatches, replaceAllMatches, replaceMatch, stepMatch, type FindOptions } from "../../src/modules/yaml-find";

const opts = (over: Partial<FindOptions> = {}): FindOptions => ({ caseSensitive: false, wholeWord: false, regexp: false, ...over });

describe("YAML find", () => {
  it("finds literal matches and honours case", () => {
    expect(findMatches("replicas: 3\nReplicas: 1\nreplicas: 3", "replicas", opts()).matches).toEqual([
      { from: 0, to: 8 },
      { from: 12, to: 20 },
      { from: 24, to: 32 },
    ]);
    expect(findMatches("replicas: 3\nReplicas: 1\nreplicas: 3", "replicas", opts({ caseSensitive: true })).matches.map((m) => m.from))
      .toEqual([0, 24]);
  });

  it("finds regular expressions, reports bad ones and skips empty loops", () => {
    const text = "a1 b22 c333";
    expect(findMatches(text, "\\d+", opts({ regexp: true })).matches).toEqual([
      { from: 1, to: 2 },
      { from: 4, to: 6 },
      { from: 8, to: 11 },
    ]);
    expect(findMatches(text, "(", opts({ regexp: true }))).toEqual({ matches: [], error: true });
    expect(findMatches("abc", "", opts())).toEqual({ matches: [], error: false });
    // выражение с пустыми совпадениями не зацикливается
    const empty = findMatches("ab", "a*", opts({ regexp: true }));
    expect(empty.error).toBe(false);
    expect(empty.matches.length).toBeGreaterThan(0);
  });

  it("matches whole words and unicode letters", () => {
    const text = "app: api\napp_name: apix\nпривет: мир";
    expect(findMatches(text, "app", opts({ wholeWord: true })).matches).toEqual([{ from: 0, to: 3 }]);
    expect(findMatches(text, "привет", opts({ wholeWord: true })).matches).toEqual([{ from: 24, to: 30 }]);
    expect(findMatches("foo-bar foo", "foo", opts({ wholeWord: true })).matches).toEqual([
      { from: 0, to: 3 },
      { from: 8, to: 11 },
    ]);
  });

  it("steps to the next and previous match with wrap-around", () => {
    const m = [{ from: 2, to: 5 }, { from: 10, to: 13 }, { from: 20, to: 23 }];
    expect(stepMatch(m, 0, 1, true)).toBe(0);
    expect(stepMatch(m, 5, 1, true)).toBe(1);
    expect(stepMatch(m, 23, 1, true)).toBe(0);
    expect(stepMatch(m, 10, -1, true)).toBe(0);
    expect(stepMatch(m, 2, -1, true)).toBe(2);
    expect(stepMatch([], 0, 1)).toBe(-1);
  });

  it("replaces one match and all matches, expanding regex groups only", () => {
    const text = "name: api\nname: api\n";
    expect(replaceMatch(text, "api", opts(), "web", { from: 6, to: 9 })).toEqual({ text: "name: web\nname: api\n", count: 1 });
    expect(replaceAllMatches(text, "api", opts(), "web")).toEqual({ text: "name: web\nname: web\n", count: 2 });
    // в обычном поиске $1 остаётся текстом замены
    expect(replaceAllMatches("x=1", "1", opts(), "$1")).toEqual({ text: "x=$1", count: 1 });
    expect(replaceAllMatches("app: old", "app: (\\w+)", opts({ regexp: true }), "app: $1-new")).toEqual({ text: "app: old-new", count: 1 });
    expect(replaceAllMatches("a b", "(?<x>a)|b", opts({ regexp: true }), "[$&]")).toEqual({ text: "[a] [b]", count: 2 });
    expect(replaceAllMatches("a b", "z", opts(), "x")).toEqual({ text: "a b", count: 0 });
  });
});
