import ts from "typescript";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The backend sends Rust structs across IPC and receives them in command arguments; the UI names
// their fields in TypeScript generics. TypeScript never sees the Rust definitions, so a renamed or
// mistyped field compiles on both sides and turns into `undefined` at runtime. This test parses the
// Rust structs and asks the TypeScript compiler which fields the UI actually expects, then reports
// any field the backend does not send. Fields present in Rust but omitted in TypeScript are fine:
// the UI may read only the part it needs.
const root = (path: string) => fileURLToPath(new URL(`../../${path}`, import.meta.url));

function files(dir: string, ext: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name), ext) : e.name.endsWith(ext) ? [join(dir, e.name)] : [],
  );
}

function camel(x: string): string {
  const p = x.split("_");
  return p[0] + p.slice(1).map((w) => w[0].toUpperCase() + w.slice(1)).join("");
}

function pascal(x: string): string {
  return x.split("_").map((w) => w[0].toUpperCase() + w.slice(1)).join("");
}

type RustStruct = { file: string; fields: Set<string> };
type RustParam = { name: string; type: string };
type RustCommand = { file: string; returns: string; params: RustParam[] };

// Names that wrap a payload struct or cannot be a serialized struct themselves.
const WRAPPERS = new Set([
  "Result", "Option", "Vec", "HashMap", "BTreeMap", "BTreeSet", "HashSet", "Box", "Arc", "Mutex",
  "RwLock", "Cow", "String", "Value", "bool", "AppHandle", "State", "Window", "WebviewWindow",
  "usize", "u8", "u16", "u32", "u64", "u128", "i8", "i16", "i32", "i64", "i128", "f32", "f64", "str",
]);

function readRust() {
  const structs = new Map<string, RustStruct[]>();
  const commands = new Map<string, RustCommand[]>();
  for (const file of files(root("src-tauri/src"), ".rs")) {
    const src = readFileSync(file, "utf8");
    const structRe = /(?:^|\n)((?:#\[[^\]]*\]\s*)*)(?:pub(?:\([^)]*\))?\s+)?struct\s+([A-Za-z0-9_]+)\s*\{([\s\S]*?)\n\}/g;
    for (const m of src.matchAll(structRe)) {
      const attrs = m[1];
      if (!/Serialize|Deserialize/.test(attrs)) continue;
      const renameAll = /rename_all\s*=\s*"([^"]+)"/.exec(attrs)?.[1] ?? null;
      const fields = new Set<string>();
      let skip = false;
      let rename: string | null = null;
      for (const raw of m[3].split("\n")) {
        let line = raw.trim();
        if (!line || line.startsWith("//")) continue;
        while (line.startsWith("#[")) {
          const end = line.indexOf("]");
          const attr = line.slice(0, end + 1);
          if (/serde\([^)]*\bskip\b/.test(attr)) skip = true;
          rename = /serde\([^)]*\brename\s*=\s*"([^"]+)"/.exec(attr)?.[1] ?? rename;
          line = line.slice(end + 1).trim();
        }
        if (!line) continue;
        const field = /^(?:pub(?:\([^)]*\))?\s+)?(?:r#)?([a-zA-Z_][a-zA-Z0-9_]*)\s*:/.exec(line);
        if (!field) continue;
        let name = rename ?? field[1];
        if (!rename && renameAll === "camelCase") name = camel(name);
        else if (!rename && renameAll === "lowercase") name = name.toLowerCase();
        else if (!rename && renameAll === "PascalCase") name = pascal(name);
        if (!skip) fields.add(name);
        skip = false;
        rename = null;
      }
      const list = structs.get(m[2]) ?? [];
      list.push({ file, fields });
      structs.set(m[2], list);
    }

    const commandRe = /#\[tauri::command[^\]]*\](?:[ \t]*\/\/[^\n]*\r?\n|[ \t]*\r?\n)*[ \t]*(?:pub\s+)?(?:async\s+)?fn\s+([a-z0-9_]+)\s*\(([\s\S]*?)\)\s*(?:->\s*([^{]+))?\{/g;
    for (const m of src.matchAll(commandRe)) {
      const params: RustParam[] = [];
      const parts: string[] = [];
      let depth = 0;
      let part = "";
      for (const ch of m[2].trim()) {
        if ("<([".includes(ch)) depth++;
        else if (">)]".includes(ch)) depth--;
        if (ch === "," && depth === 0) {
          parts.push(part);
          part = "";
        } else {
          part += ch;
        }
      }
      if (part.trim()) parts.push(part);
      for (const p of parts) {
        const pm = /^([a-z0-9_]+)\s*:\s*([\s\S]+)$/.exec(p.trim());
        if (pm) params.push({ name: pm[1], type: pm[2].trim() });
      }
      const list = commands.get(m[1]) ?? [];
      list.push({ file, returns: (m[3] ?? "").trim(), params });
      commands.set(m[1], list);
    }
  }
  return { structs, commands };
}

function namedTypes(type: string): string[] {
  const names = (type.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []).filter((id) => /^[A-Z]/.test(id) && !WRAPPERS.has(id));
  return [...new Set(names)];
}

/** Struct candidates for a Rust type, preferring definitions in the command's own file. */
function candidates(structs: Map<string, RustStruct[]>, type: string, commandFile: string): RustStruct[] {
  const out: RustStruct[] = [];
  for (const name of namedTypes(type)) {
    const all = structs.get(name) ?? [];
    const local = all.filter((s) => s.file === commandFile);
    const chosen = local.length ? local : all;
    for (const s of chosen) if (!out.includes(s)) out.push(s);
  }
  return out;
}

function objectFields(type: ts.Type, checker: ts.TypeChecker): Set<string> | null {
  const meaningful = type.types?.filter((t) => !(t.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void)));
  if (meaningful && meaningful.length === 1) return objectFields(meaningful[0], checker);
  if (meaningful && meaningful.length > 1) {
    const union = new Set<string>();
    for (const t of meaningful) {
      const fields = objectFields(t, checker);
      if (!fields) return null;
      for (const f of fields) union.add(f);
    }
    return union;
  }
  if (type.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void)) return null;
  if (type.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike)) return null;
  if (checker.isArrayType(type) || type.symbol?.name === "Array" || type.symbol?.name === "ReadonlyArray") {
    const args = checker.getTypeArguments(type as ts.TypeReference);
    if (args.length === 1) return objectFields(args[0], checker);
    const indexed = type.getNumberIndexType();
    return indexed ? objectFields(indexed, checker) : null;
  }
  const props = checker.getPropertiesOfType(type);
  if (!props.length) return null;
  const fields = new Set<string>();
  for (const p of props) {
    // built-in helpers from lib.*.d.ts mean the type is not a plain serialized struct
    if (p.name.startsWith("__")) return null;
    fields.add(p.name);
  }
  return fields;
}

describe("IPC field contract", () => {
  const { structs, commands } = readRust();
  const configPath = root("tsconfig.json");
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root(""));
  const program = ts.createProgram(parsed.fileNames, { ...parsed.options, noEmit: true });
  const checker = program.getTypeChecker();

  const diffs: { command: string; direction: string; struct: string; tsOnly: string[]; file: string }[] = [];
  const seen = new Set<string>();
  let checked = 0;

  function compare(command: string, direction: string, struct: RustStruct, tsFields: Set<string>, file: string) {
    const tsOnly = [...tsFields].filter((f) => !struct.fields.has(f)).sort();
    checked++;
    if (!tsOnly.length) return;
    const key = `${command}|${direction}|${[...struct.fields].sort().join(",")}`;
    if (seen.has(key)) return;
    seen.add(key);
    diffs.push({ command, direction, struct: `${struct.file.slice(root("").length)}`, tsOnly, file: file.slice(root("").length) });
  }

  for (const file of parsed.fileNames) {
    const sf = program.getSourceFile(file);
    if (!sf) continue;
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "invoke") {
        const cmdArg = node.arguments[0];
        const cmd = cmdArg && ts.isStringLiteral(cmdArg) ? cmdArg.text : null;
        const defs = cmd ? commands.get(cmd) : undefined;
        if (cmd && defs?.length === 1) {
          const def = defs[0];
          const returnType = node.typeArguments?.[0];
          if (returnType) {
            const tsFields = objectFields(checker.getTypeFromTypeNode(returnType), checker);
            const structCands = candidates(structs, def.returns, def.file);
            if (tsFields && structCands.length === 1) compare(cmd, "return", structCands[0], tsFields, file);
          }
          const args = node.arguments[1];
          if (args) {
            const argType = checker.getTypeAtLocation(args);
            for (const p of def.params) {
              const prop = checker.getPropertyOfType(argType, camel(p.name)) ?? checker.getPropertyOfType(argType, p.name);
              if (!prop) continue;
              const tsFields = objectFields(checker.getTypeOfSymbolAtLocation(prop, args), checker);
              const structCands = candidates(structs, p.type, def.file);
              if (tsFields && structCands.length === 1) compare(cmd, `param ${p.name}`, structCands[0], tsFields, file);
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(sf);
  }

  it("checks a meaningful number of fields (a broken parser must not make the test pass)", () => {
    expect(structs.size).toBeGreaterThan(80);
    expect(checked).toBeGreaterThan(150);
  });

  it("every field the UI expects exists in the Rust struct sent over IPC", () => {
    expect(diffs).toEqual([]);
  });
});
