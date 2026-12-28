#!/usr/bin/env node
// Actions in GitHub workflows must be pinned to a full commit SHA, not a moving tag.
// Runs in CI and fails with file:line when a `uses:` reference is a tag/branch.
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SHA = /^[0-9a-f]{40}$/;

/** Return references in a workflow text that are not pinned to a 40-character commit SHA. */
export function unpinnedUses(text, file = "workflow.yml") {
  const problems = [];
  text.split(/\r?\n/).forEach((line, i) => {
    const m = /^\s*(?:-\s*)?uses:\s*(?:'([^']+)'|"([^"]+)"|([^\s#]+))/.exec(line);
    if (!m) return;
    const uses = m[1] ?? m[2] ?? m[3];
    if (uses.startsWith("./") || uses.startsWith("docker://")) return;
    const at = uses.lastIndexOf("@");
    if (at < 0) {
      problems.push({ file, line: i + 1, uses, why: "no @ref" });
      return;
    }
    const ref = uses.slice(at + 1);
    if (!SHA.test(ref)) problems.push({ file, line: i + 1, uses, why: "not a 40-character commit SHA" });
  });
  return problems;
}

/** Check every *.yml/*.yaml file in the workflows directory. */
export function checkWorkflowDir(dir) {
  const problems = [];
  for (const name of readdirSync(dir).filter((f) => /\.ya?ml$/i.test(f)).sort()) {
    problems.push(...unpinnedUses(readFileSync(join(dir, name), "utf8"), `.github/workflows/${name}`));
  }
  return problems;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const dir = process.argv[2] ?? ".github/workflows";
  const problems = checkWorkflowDir(dir);
  if (problems.length) {
    console.error("✗ Actions must be pinned to a full commit SHA:");
    for (const p of problems) console.error(`  ${p.file}:${p.line}: ${p.uses} — ${p.why}`);
    console.error("Pin them as owner/action@<40-char sha> # version.");
    process.exit(1);
  }
  console.log(`✓ GitHub Actions are pinned to commit SHAs (${dir})`);
}
