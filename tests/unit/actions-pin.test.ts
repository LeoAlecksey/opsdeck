import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { unpinnedUses } from "../../scripts/check-actions.mjs";

describe("GitHub Actions pinning", () => {
  it("flags tags and branches but accepts commit SHAs and local actions", () => {
    const yml = [
      "steps:",
      "  - uses: actions/checkout@v4",
      '  - uses: "owner/tool@main"',
      "  - uses: owner/pinned@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0",
      "  - uses: ./local-action",
      "  - uses: docker://alpine:3.20",
    ].join("\n");
    expect(unpinnedUses(yml, "test.yml").map((p) => [p.line, p.why])).toEqual([
      [2, "not a 40-character commit SHA"],
      [3, "not a 40-character commit SHA"],
    ]);
  });

  it("all repository workflows use pinned actions", () => {
    const dir = ".github/workflows";
    const problems = readdirSync(dir)
      .filter((f) => /\.ya?ml$/i.test(f))
      .flatMap((f) => unpinnedUses(readFileSync(`${dir}/${f}`, "utf8"), f));
    expect(problems).toEqual([]);
  });
});
