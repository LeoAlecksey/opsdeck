import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The backend and the UI name every IPC command twice: `#[tauri::command]` plus `generate_handler!`
// in Rust and `invoke("…")` in TypeScript. The compiler checks only the Rust half, so a renamed or
// forgotten command reaches the release as «command not found» inside a running app. These tests
// read both sides and fail on a name that exists on only one of them.
const root = (path: string) => fileURLToPath(new URL(`../../${path}`, import.meta.url));

function files(dir: string, ext: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name), ext) : e.name.endsWith(ext) ? [join(dir, e.name)] : [],
  );
}

// The attribute may be followed by comments before the signature (clip_read explains itself).
// Each repeated line ends with `\r?\n`, so the alternatives cannot overlap and backtrack.
const COMMAND_RE = /#\[tauri::command[^\]]*\](?:[ \t]*(?:\/\/[^\r\n]*)?\r?\n)*[ \t]*(?:pub\s+)?(?:async\s+)?fn\s+([a-z0-9_]+)/g;

function rustCommands(src: string): Set<string> {
  return new Set([...src.matchAll(COMMAND_RE)].map((m) => m[1]));
}

function rustCommandNames(): Set<string> {
  const found = new Set<string>();
  for (const file of files(root("src-tauri/src"), ".rs")) {
    for (const name of rustCommands(readFileSync(file, "utf8"))) found.add(name);
  }
  return found;
}

function registeredCommands(): Set<string> {
  const lib = readFileSync(join(root("src-tauri/src"), "lib.rs"), "utf8");
  const list = /generate_handler!\[([\s\S]*?)\]/.exec(lib)?.[1] ?? "";
  return new Set([...list.matchAll(/::([a-z0-9_]+)/g)].map((m) => m[1]));
}

function invokedCommands(): Set<string> {
  // invoke<Record<string, string>>("…"): the generic may contain nested angle brackets
  const invoke = /invoke\s*(?:<[^"(]*>)?\s*\(\s*"([a-z0-9_]+)"/g;
  const found = new Set<string>();
  for (const file of files(root("src"), ".ts")) {
    for (const m of readFileSync(file, "utf8").matchAll(invoke)) found.add(m[1]);
  }
  return found;
}

function eventFile(path: string): string {
  return readFileSync(join(root(path)), "utf8");
}

// Events cross the IPC boundary as plain strings: `emit("name")` in Rust and `listen("name")` in the
// web view. One side renaming or writing a typo silently drops the event, so both registries must
// match and no call site may bypass them with a raw literal.
function rustEvents() {
  const src = eventFile("src-tauri/src/events.rs");
  const constants = [...src.matchAll(/pub const [A-Z0-9_]+: &str = "([^"]+)";/g)].map((m) => m[1]);
  const templates = [...src.matchAll(/pub fn [a-z0-9_]+\([^)]*\) -> String \{[^}]*format!\("([^"]+)"/g)]
    .map((m) => m[1].replace(/\{[a-z0-9_]+\}/g, "{}"));
  return { constants, templates };
}

function tsEvents() {
  const src = eventFile("src/modules/events.ts");
  const constants = [...src.matchAll(/export const [A-Z0-9_]+ = "([^"]+)";/g)].map((m) => m[1]);
  const templates = [...src.matchAll(/export const [a-zA-Z0-9_]+ = \([^)]*\) => `([^`]+)`;/g)]
    .map((m) => m[1].replace(/\$\{[^}]+\}/g, "{}"));
  return { constants, templates };
}

function rawEventLiterals(): string[] {
  const found: string[] = [];
  const rustEmit = /(?:\.emit|Emitter::emit)\s*\(\s*(?:&?[A-Za-z_][\w.]*\s*,\s*)?(?:&\s*)?(?:format!\s*\(\s*)?"/;
  const tsListen = /\blisten\s*(?:<[^()]*>)?\s*\(\s*["'`]/;
  const tsEmitTo = /\bemitTo\s*\(\s*[^,()]+,\s*["'`]/;
  for (const file of files(root("src-tauri/src"), ".rs")) {
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((line, i) => {
      if (!line.trimStart().startsWith("//") && rustEmit.test(line)) found.push(`${file.slice(root("").length)}:${i + 1}`);
    });
  }
  for (const file of files(root("src"), ".ts")) {
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((line, i) => {
      if (!line.trimStart().startsWith("//") && (tsListen.test(line) || tsEmitTo.test(line))) {
        found.push(`${file.slice(root("").length)}:${i + 1}`);
      }
    });
  }
  return found;
}

describe("IPC command contract", () => {
  const commands = rustCommandNames();
  const registered = registeredCommands();
  const invoked = invokedCommands();

  it("finds both sides (a broken pattern must not make the check pass)", () => {
    expect(commands.size).toBeGreaterThan(200);
    expect(invoked.size).toBeGreaterThan(200);
  });

  it("parses commands behind comments and CRLF line endings", () => {
    const src = "#[tauri::command]\r\n// first\r\n// second\r\npub async fn foo() {}\n" +
      "#[tauri::command(rename_all = \"snake_case\")]\n\npub fn bar() {}\n";
    expect([...rustCommands(src)]).toEqual(["foo", "bar"]);
  });

  it("every command the UI invokes is registered in the backend", () => {
    expect([...invoked].filter((name) => !registered.has(name)).sort()).toEqual([]);
  });

  it("every #[tauri::command] is listed in generate_handler!", () => {
    expect([...commands].filter((name) => !registered.has(name)).sort()).toEqual([]);
  });

  it("every name in generate_handler! is a #[tauri::command]", () => {
    expect([...registered].filter((name) => !commands.has(name)).sort()).toEqual([]);
  });
});

describe("IPC event contract", () => {
  const rust = rustEvents();
  const ts = tsEvents();

  it("finds both registries (a broken pattern must not make the check pass)", () => {
    expect(rust.constants.length).toBeGreaterThanOrEqual(15);
    expect(rust.templates.length).toBeGreaterThanOrEqual(10);
    expect(ts.constants.length).toBe(rust.constants.length);
    expect(ts.templates.length).toBe(rust.templates.length);
  });

  it("static event names match between Rust and TypeScript", () => {
    expect([...rust.constants].sort()).toEqual([...ts.constants].sort());
  });

  it("dynamic event templates match between Rust and TypeScript", () => {
    expect([...rust.templates].sort()).toEqual([...ts.templates].sort());
  });

  it("emit, listen and emitTo use the registry instead of raw names", () => {
    expect(rawEventLiterals()).toEqual([]);
  });
});
