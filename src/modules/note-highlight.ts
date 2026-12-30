import { Language, LanguageSupport } from "@codemirror/language";
import { classHighlighter, highlightCode } from "@lezer/highlight";
import { languageFor } from "./languages";

const aliases = new Map(Object.entries({
  javascript: "js", typescript: "ts", python: "py", rust: "rs", shell: "sh",
  console: "sh", golang: "go", terraform: "tf", postgresql: "sql", mysql: "sql", mssql: "sql",
}));

export function highlightNote(code: HTMLElement) {
  const lang = code.className.match(/\blanguage-([\w+#.-]+)/)?.[1].toLowerCase();
  const source = code.textContent ?? "";
  if (!lang || !source || source.length > 100_000) return;
  const { ext } = languageFor(lang === "dockerfile" ? lang : "note." + (aliases.get(lang) ?? lang));
  const language = ext instanceof LanguageSupport ? ext.language : ext;
  if (!(language instanceof Language)) return;
  const fragment = document.createDocumentFragment();
  highlightCode(source, language.parser.parse(source), classHighlighter, (text, classes) => {
    if (!classes) return fragment.append(text);
    const span = document.createElement("span");
    span.className = classes;
    span.textContent = text;
    fragment.append(span);
  }, () => fragment.append("\n"));
  code.replaceChildren(fragment);
}
