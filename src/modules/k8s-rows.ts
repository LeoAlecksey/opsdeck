/**
 * Filtered and sorted rows of a big table are rebuilt on every watch batch and every redraw.
 * The inputs are a handful of strings (filters, sort, metrics version) plus the array of objects
 * itself: while neither changed, the previous result is exactly the same. `items` is replaced on
 * every data change, so its identity is the data version — no extra counters in each mutation.
 */
export class RowsCache<T> {
  private items: T[] | null = null;
  private key = "";
  private rows: T[] = [];

  get(items: T[], key: string, build: () => T[]): T[] {
    if (items !== this.items || key !== this.key) {
      this.rows = build();
      this.items = items;
      this.key = key;
    }
    return this.rows;
  }
}
