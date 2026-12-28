import type { Extension } from "@codemirror/state";
import { StreamLanguage } from "@codemirror/language";
import { hcl } from "./hcl";
import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { yaml } from "@codemirror/lang-yaml";
import { markdown } from "@codemirror/lang-markdown";
import { python } from "@codemirror/lang-python";
import { rust } from "@codemirror/lang-rust";
import { go } from "@codemirror/lang-go";
import { sql } from "@codemirror/lang-sql";
import { html } from "@codemirror/lang-html";
import { css } from "@codemirror/lang-css";
import { shell } from "@codemirror/legacy-modes/mode/shell";
import { dockerFile } from "@codemirror/legacy-modes/mode/dockerfile";
import { toml } from "@codemirror/legacy-modes/mode/toml";
import { diff } from "@codemirror/legacy-modes/mode/diff";
import { properties } from "@codemirror/legacy-modes/mode/properties";
import { nginx } from "@codemirror/legacy-modes/mode/nginx";

export function languageFor(path: string): { ext: Extension; name: string } {
  const name = (path.split("/").pop() || path).toLowerCase();
  const ext = name.includes(".") ? name.split(".").pop()! : "";
  const legacy = (p: Parameters<typeof StreamLanguage.define>[0], n: string) => ({ ext: StreamLanguage.define(p), name: n });
  if (name === "dockerfile" || name.endsWith(".dockerfile") || name.startsWith("dockerfile.")) return legacy(dockerFile, "Dockerfile");
  if (["makefile", ".bashrc", ".zshrc", ".profile", ".bash_profile"].includes(name)) return legacy(shell, "Shell");
  switch (ext) {
    case "ts": case "mts": case "cts": return { ext: javascript({ typescript: true }), name: "TypeScript" };
    case "tsx": return { ext: javascript({ typescript: true, jsx: true }), name: "TSX" };
    case "js": case "mjs": case "cjs": return { ext: javascript(), name: "JavaScript" };
    case "jsx": return { ext: javascript({ jsx: true }), name: "JSX" };
    case "json": case "jsonc": case "json5": return { ext: json(), name: "JSON" };
    case "yaml": case "yml": return { ext: yaml(), name: "YAML" };
    case "md": case "markdown": return { ext: markdown(), name: "Markdown" };
    case "py": return { ext: python(), name: "Python" };
    case "rs": return { ext: rust(), name: "Rust" };
    case "go": return { ext: go(), name: "Go" };
    case "sql": return { ext: sql(), name: "SQL" };
    case "html": case "htm": case "vue": case "svelte": return { ext: html(), name: "HTML" };
    case "css": case "scss": case "less": return { ext: css(), name: "CSS" };
    case "tf": case "tfvars": case "hcl": case "nomad": return { ext: hcl(), name: "Terraform" };
    case "sh": case "bash": case "zsh": case "env": return legacy(shell, "Shell");
    case "toml": return legacy(toml, "TOML");
    case "diff": case "patch": return legacy(diff, "Diff");
    case "ini": case "conf": case "cfg": case "properties": return name.includes("nginx") ? legacy(nginx, "Nginx") : legacy(properties, "INI");
    default: return { ext: [], name: "Текст" };
  }
}
