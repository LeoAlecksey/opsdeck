/**
 * Файлы, которые выделяет Shift+клик: всё между опорной строкой и нажатой
 * в том порядке, в каком их показывает дерево. Без опоры выделяется только нажатый.
 */
export function rangeSelect(order: readonly string[], anchor: string | null, target: string): string[] {
  const to = order.indexOf(target);
  if (to < 0) return [];
  const from = anchor ? order.indexOf(anchor) : -1;
  if (from < 0) return [target];
  return order.slice(Math.min(from, to), Math.max(from, to) + 1);
}
