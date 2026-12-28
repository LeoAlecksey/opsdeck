/** Поиск и замена в обычном тексте (textarea YAML): то же, что делает панель поиска CodeMirror. */
export type FindOptions = { caseSensitive: boolean; wholeWord: boolean; regexp: boolean };
export type Match = { from: number; to: number };
export type FindResult = { matches: Match[]; error: boolean };
export type ReplaceResult = { text: string; count: number };

const WORD = /[\p{L}\p{N}_]/u;

function wordBefore(text: string, index: number): boolean {
  if (index <= 0) return false;
  const c = text.charCodeAt(index - 1);
  const at = c >= 0xdc00 && c <= 0xdfff && index >= 2 ? index - 2 : index - 1;
  return WORD.test(String.fromCodePoint(text.codePointAt(at)!));
}

function wordAfter(text: string, index: number): boolean {
  if (index >= text.length) return false;
  return WORD.test(String.fromCodePoint(text.codePointAt(index)!));
}

type Hit = { from: number; to: number; raw: string; groups: string[] };

/** Перебирает совпадения запроса в тексте; при ошибке в регулярном выражении сообщает об этом. */
function scan(text: string, query: string, opts: FindOptions, onHit: (hit: Hit) => boolean | void): { error: boolean } {
  if (!query) return { error: false };
  let re: RegExp;
  try {
    const source = opts.regexp ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    re = new RegExp(source, `gm${opts.caseSensitive ? "" : "i"}`);
  } catch {
    return { error: true };
  }
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const from = m.index;
    const to = from + m[0].length;
    if (!opts.wholeWord || !m[0].length || (!wordBefore(text, from) && !wordAfter(text, to))) {
      if (onHit({ from, to, raw: m[0], groups: m.slice(1).map((g) => g ?? "") }) === false) break;
    }
    if (m[0].length === 0) re.lastIndex = from + 1;
  }
  return { error: false };
}

/** Все совпадения запроса в тексте; пустой запрос или неверное выражение — пустой список. */
export function findMatches(text: string, query: string, opts: FindOptions): FindResult {
  const matches: Match[] = [];
  const { error } = scan(text, query, opts, (h) => { matches.push({ from: h.from, to: h.to }); });
  return { matches: error ? [] : matches, error };
}

/** Номер следующего (dir = 1) или предыдущего (dir = -1) совпадения от позиции; -1 — совпадений нет. */
export function stepMatch(matches: Match[], pos: number, dir: 1 | -1, inclusive = false): number {
  if (!matches.length) return -1;
  if (dir > 0) {
    const i = matches.findIndex((m) => (inclusive ? m.from >= pos : m.from > pos));
    return i >= 0 ? i : 0;
  }
  for (let i = matches.length - 1; i >= 0; i--) {
    if (inclusive ? matches[i].from < pos : matches[i].to < pos) return i;
  }
  return matches.length - 1;
}

function expandReplacement(replacement: string, hit: Hit, regexp: boolean): string {
  if (!regexp) return replacement;
  return replacement.replace(/\$([$&]|\d+)/g, (all, key: string) => {
    if (key === "$") return "$";
    if (key === "&") return hit.raw;
    for (let len = key.length; len > 0; len--) {
      const n = Number(key.slice(0, len));
      if (n > 0 && n <= hit.groups.length) return hit.groups[n - 1] + key.slice(len);
    }
    return all;
  });
}

/** Заменить все совпадения; для регулярного выражения в замене работают $&, $$ и $1…$9. */
export function replaceAllMatches(text: string, query: string, opts: FindOptions, replacement: string): ReplaceResult {
  let out = "";
  let last = 0;
  let count = 0;
  const { error } = scan(text, query, opts, (h) => {
    out += text.slice(last, h.from) + expandReplacement(replacement, h, opts.regexp);
    last = h.to;
    count++;
  });
  if (error || !count) return { text, count: 0 };
  return { text: out + text.slice(last), count };
}

/** Заменить одно совпадение с заданными границами. */
export function replaceMatch(text: string, query: string, opts: FindOptions, replacement: string, target: Match): ReplaceResult {
  let out: string | null = null;
  scan(text, query, opts, (h) => {
    if (h.from !== target.from || h.to !== target.to) return;
    out = text.slice(0, h.from) + expandReplacement(replacement, h, opts.regexp) + text.slice(h.to);
    return false;
  });
  return out === null ? { text, count: 0 } : { text: out, count: 1 };
}
