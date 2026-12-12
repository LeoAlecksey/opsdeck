import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { SearchQuery } from "@codemirror/search";
import { countMatches } from "../../src/modules/findcount";

function state(doc: string, from = 0, to = 0) {
  return EditorState.create({ doc, selection: { anchor: from, head: to } });
}
const query = (search: string, extra: Partial<{ caseSensitive: boolean; regexp: boolean; wholeWord: boolean }> = {}) =>
  new SearchQuery({ search, ...extra });

describe("in-file search count", () => {
  it("counts every match and finds the selected one", () => {
    const st = state("one two one two one");
    expect(countMatches(st, query("one"))).toEqual({ total: 3, index: 0, capped: false });
    expect(countMatches(state("one two one", 8, 11), query("one"))).toEqual({ total: 2, index: 2, capped: false });
  });

  it("honours case, whole words and regular expressions", () => {
    const st = state("One one ONE have");
    expect(countMatches(st, query("one", { caseSensitive: true }))).toEqual({ total: 1, index: 0, capped: false });
    expect(countMatches(st, query("one", { wholeWord: true }))).toEqual({ total: 3, index: 0, capped: false });
    expect(countMatches(st, query("one|two", { regexp: true }))).toEqual({ total: 3, index: 0, capped: false });
    expect(countMatches(st, query("on(e)", { regexp: true }))).toEqual({ total: 3, index: 0, capped: false });
  });

  it("stops at the limit and says so", () => {
    const st = state("x ".repeat(20).trim());
    expect(countMatches(st, query("x"), 5)).toEqual({ total: 5, index: 0, capped: true });
    expect(countMatches(st, query("x"), 20)).toEqual({ total: 20, index: 0, capped: false });
  });

  it("an empty or broken query has no matches", () => {
    const st = state("one");
    expect(countMatches(st, query(""))).toEqual({ total: 0, index: 0, capped: false });
    expect(countMatches(st, query("("))).toEqual({ total: 0, index: 0, capped: false });
  });
});
