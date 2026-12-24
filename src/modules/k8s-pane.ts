/** Height of the Kubernetes details drawer: never below `min`, leaving `reserve` px for the list. */
export function clampDrawerHeight(want: number, available: number, min = 120, reserve = 160): number {
  const max = Math.max(min, available - reserve);
  if (!Number.isFinite(want)) return min;
  return Math.max(min, Math.min(max, Math.round(want)));
}
