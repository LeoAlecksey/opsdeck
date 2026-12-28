/** Kind id to remember between launches: only built-in kinds, never a CRD/External Secrets kind
 * defined by the current cluster (it may be absent in the next one). */
export function storedKindId(kind: { id: string; crd?: boolean }, builtins: readonly { id: string }[]): string | null {
  if (kind.crd) return null;
  const builtin = builtins.find((b) => b.id === kind.id);
  return builtin ? builtin.id : null;
}
