import { expect, test } from "vitest";
import { tableCell } from "../../src/modules/note-table";

test("table cell preserves backslashes and escapes pipes", () => {
  expect(tableCell("a\\|b\nc")).toBe("a\\\\\\|b<br>c");
});
