import type { EditorState } from "@codemirror/state";
import type { SearchQuery } from "@codemirror/search";

export type MatchCount = { total: number; index: number; capped: boolean };

/**
 * Сколько раз запрос встречается в документе и на каком совпадении стоит курсор.
 * Счёт останавливается на `limit`: в большом файле пересчитывать всё ради подписи в попапе
 * незачем, «1000+» не хуже точного числа.
 */
export function countMatches(state: EditorState, query: SearchQuery, limit = 999): MatchCount {
  if (!query.search || !query.valid) return { total: 0, index: 0, capped: false };
  const sel = state.selection.main;
  let total = 0, index = 0, capped = false;
  try {
    const cur = query.getCursor(state);
    for (let step = cur.next(); !step.done; step = cur.next()) {
      total++;
      if (step.value.from === sel.from && step.value.to === sel.to) index = total;
      if (total >= limit) {
        capped = !cur.next().done;
        break;
      }
    }
  } catch {
    return { total: 0, index: 0, capped: false };
  }
  return { total, index, capped };
}
