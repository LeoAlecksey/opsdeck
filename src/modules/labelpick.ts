import { parseSelector, splitTerms, type Term } from "./labelsel";

/** A label key and the values found on the objects, most common first. */
export type LabelGroup = {
  key: string;
  /** how many objects have this key at all */
  count: number;
  values: { value: string; count: number }[];
};

type Labeled = { metadata?: { labels?: Record<string, string> | null } };

/**
 * Collects the labels that actually exist on the given objects, for the picker:
 * the user chooses from what the cluster shows instead of typing `app=api` by heart.
 */
export function collectLabels(objs: Labeled[]): LabelGroup[] {
  const keys = new Map<string, { count: number; values: Map<string, number> }>();
  for (const o of objs) {
    const labels = o.metadata?.labels;
    if (!labels) continue;
    for (const [key, value] of Object.entries(labels)) {
      let g = keys.get(key);
      if (!g) keys.set(key, (g = { count: 0, values: new Map() }));
      g.count++;
      g.values.set(value, (g.values.get(value) ?? 0) + 1);
    }
  }
  return [...keys]
    .map(([key, g]) => ({
      key,
      count: g.count,
      values: [...g.values]
        .map(([value, count]) => ({ value, count }))
        .sort((a, b) => b.count - a.count || Number(a.value === "") - Number(b.value === "") || a.value.localeCompare(b.value)),
    }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

/** Every term of the selector, skipping the broken one instead of losing the rest of the text. */
function terms(selector: string): Term[] {
  const out: Term[] = [];
  for (const text of splitTerms(selector)) {
    try {
      out.push(...parseSelector(text));
    } catch {
      // a half-typed term stays in the field as it is; the picker just cannot mark it
    }
  }
  return out;
}

/** Values of one key the selector already equals or lists in `in (…)`. */
export function pickedValues(selector: string, key: string): string[] {
  return terms(selector).flatMap((t) => {
    if (t.key !== key) return [];
    if (t.op === "eq") return [t.value];
    if (t.op === "in") return t.values;
    return [];
  });
}

/**
 * Adds or removes one `key=value` in a selector, keeping the other terms as typed.
 * Two values of the same key become `key in (a, b)`: `key=a, key=b` matches nothing.
 */
export function toggleLabel(selector: string, key: string, value: string): string {
  const kept: string[] = [];
  const values: string[] = [];
  let at = -1;
  for (const text of splitTerms(selector)) {
    let term: Term | null = null;
    try { term = parseSelector(text)[0] ?? null; } catch { /* keep it as typed */ }
    // all terms of this key are replaced: `app!=api, app=worker` would match nothing
    if (term && term.key === key) {
      if (at < 0) at = kept.length;
      if (term.op === "eq") values.push(term.value);
      else if (term.op === "in") values.push(...term.values);
      continue;
    }
    kept.push(text);
  }
  const next = values.includes(value) ? values.filter((v) => v !== value) : [...values, value];
  const term = next.length === 0 ? [] : next.length === 1 ? [`${key}=${next[0]}`] : [`${key} in (${next.join(", ")})`];
  if (at < 0) at = kept.length;
  kept.splice(at, 0, ...term);
  return kept.join(", ");
}

/** The picker's search: a hit on the key shows all its values, a hit on a value only that one. */
export function findLabels(groups: LabelGroup[], query: string): LabelGroup[] {
  const q = query.trim().toLowerCase();
  if (!q) return groups;
  return groups.flatMap((g) => {
    const values = g.key.toLowerCase().includes(q) ? g.values : g.values.filter((v) => `${g.key}=${v.value}`.toLowerCase().includes(q));
    return values.length ? [{ ...g, values }] : [];
  });
}
