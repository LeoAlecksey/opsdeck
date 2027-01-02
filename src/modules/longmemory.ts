/**
 * Optional LongMemory adapter for the local AI chat.
 *
 * Runtime setup (opt-in only; the default app never loads it):
 *   Node.js >= 20 is required by the official npm package `longmemory` (ESM, Apache-2.0).
 *   Install it with `npm install longmemory` (it is already an optionalDependency here).
 *   The SDK is imported lazily on the first ingest/recall call, so builds and the default
 *   path work without the package installed. Persistent storage uses the official options
 *   `{ store: "sqlite", db_path, tenant_id, user_id }`.
 */

export type LongMemoryOptions = {
  store?: "sqlite";
  db_path?: string;
  tenant_id?: string;
  user_id?: string;
};

export type LongMemoryIngest = { user_id: string; text: string };
export type LongMemoryQuery = { text: string; mode?: "strict" };
export type LongMemoryRecall = { text: string; items: string[]; raw: unknown };

export type MemoryProvider = {
  ingest(input: LongMemoryIngest): Promise<unknown>;
  recall(input: LongMemoryQuery): Promise<LongMemoryRecall>;
  close(): Promise<void>;
};

type SdkSession = {
  ingest(input: LongMemoryIngest): Promise<unknown>;
  recall(input: { text: string; mode: "strict" }): Promise<unknown>;
  close(): Promise<void>;
};

type SdkModule = {
  createMemory?: (options?: LongMemoryOptions) => Promise<SdkSession>;
  create_memory?: (options?: LongMemoryOptions) => Promise<SdkSession>;
};

const ENABLED_KEY = "opsdeck.ai.longmemory";

/** Opt-in switch; disabled by default so nothing imports `longmemory` unless asked. */
export function longMemoryEnabled(): boolean {
  try { return localStorage.getItem(ENABLED_KEY) === "1"; } catch { return false; }
}

export function setLongMemoryEnabled(on: boolean) {
  try { localStorage.setItem(ENABLED_KEY, on ? "1" : "0"); } catch { /* ignore */ }
}

function itemText(item: unknown): string {
  const node = item && typeof item === "object" ? (item as { node?: unknown }).node : null;
  const content = node && typeof node === "object" ? (node as { content?: unknown }).content : null;
  if (!content || typeof content !== "object") return "";
  const c = content as { raw?: unknown; original_text?: unknown; canonical?: unknown };
  for (const value of [c.raw, c.original_text, c.canonical]) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function normalizeRecall(raw: unknown): LongMemoryRecall {
  const r = raw && typeof raw === "object" ? (raw as { items?: unknown; context?: unknown }) : {};
  const items = Array.isArray(r.items) ? r.items.map(itemText).filter(Boolean) : [];
  const ctx = r.context && typeof r.context === "object" ? (r.context as { text?: unknown }) : {};
  const text = typeof ctx.text === "string" ? ctx.text : items.join("\n");
  return { text, items, raw };
}

export function createLongMemoryProvider(
  options: LongMemoryOptions = {},
  load: () => Promise<unknown> = () => import("longmemory"),
): MemoryProvider {
  let opening: Promise<SdkSession> | null = null;

  const open = () => {
    if (!opening) {
      opening = (async () => {
        const mod = (await load()) as SdkModule;
        const create = mod.createMemory ?? mod.create_memory;
        if (typeof create !== "function") throw new Error("longmemory: createMemory is unavailable");
        return create({ ...options });
      })().catch((e) => {
        opening = null;
        throw e;
      });
    }
    return opening;
  };

  return {
    async ingest(input) {
      const memory = await open();
      return memory.ingest({ user_id: input.user_id, text: input.text });
    },
    async recall(input) {
      const memory = await open();
      const raw = await memory.recall({ text: input.text, mode: input.mode ?? "strict" });
      return normalizeRecall(raw);
    },
    async close() {
      const pending = opening;
      opening = null;
      if (!pending) return;
      const memory = await pending.catch(() => null);
      if (memory) await memory.close();
    },
  };
}
