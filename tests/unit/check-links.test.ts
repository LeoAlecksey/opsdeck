import { describe, expect, it } from "vitest";
import { spawnSync, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../../scripts/check-links.mjs", import.meta.url));

const DONATE = "https://yoomoney.ru/to/4100119645604976";
const FUND = "https://yoomoney.ru/quickpay/fundraise/button?billNumber=1KLU6SPLISU.261003";
const TG = "https://t.me/sys_admin_expert";

// a published account with no known private key (the Nano burn address)
const NANO = "nano_" + "1111111111111111111111111111111111111111111111111111hifc8npp";

// Runs the script in a throwaway git repository holding the author's links and the given extra files.
function checkLinks(extra: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "check-links-"));
  try {
    const files: Record<string, string> = {
      "src/modules/settings.ts": `${DONATE}\n${TG}\n`,
      "README.md": `${DONATE}\n${TG}\n`,
      "site/index.html": `${DONATE}\n${FUND}\n${TG}\n`,
      "site/en/index.html": `${FUND}\n${TG}\n`,
      ...extra,
    };
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), text);
    }
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["add", "."], { cwd: dir });
    return spawnSync(process.execPath, [SCRIPT], { cwd: dir, encoding: "utf8" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("donation link guard", () => {
  it("passes when only the author's links are present", () => {
    expect(checkLinks({}).status).toBe(0);
  });

  it("flags a Nano wallet even without a payment word on the line", () => {
    for (const address of [NANO, NANO.replace("nano_", "xrb_")]) {
      const run = checkLinks({ "docs/support.md": `Thanks! ${address}\n` });
      expect(run.status, address).toBe(1);
      expect(run.stderr).toContain(`docs/support.md:1: адрес кошелька Nano: ${address}`);
    }
  });
});
