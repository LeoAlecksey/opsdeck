import { describe, expect, it } from "vitest";
import { createLongMemoryProvider, longMemoryEnabled, setLongMemoryEnabled } from "../../src/modules/longmemory";

const mem = new Map<string, string>();
(globalThis as any).localStorage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) };

describe("LongMemory provider", () => {
  it("is off by default and loads the SDK only on first use", async () => {
    expect(longMemoryEnabled()).toBe(false);
    setLongMemoryEnabled(true);
    expect(longMemoryEnabled()).toBe(true);
    setLongMemoryEnabled(false);
    expect(longMemoryEnabled()).toBe(false);

    let loaded = 0;
    const provider = createLongMemoryProvider({}, async () => {
      loaded++;
      return {
        createMemory: async () => ({
          ingest: async () => ({}),
          recall: async () => ({ items: [], context: { text: "" } }),
          close: async () => {},
        }),
      };
    });
    expect(loaded).toBe(0);
    await provider.ingest({ user_id: "alice", text: "hello" });
    expect(loaded).toBe(1);
    await provider.close();
  });

  it("round-trips through the installed longmemory package", async () => {
    const memory = await createLongMemoryProvider();
    try {
      expect(await memory.ingest({ user_id: "alice", text: "I prefer TypeScript" })).toBeTruthy();
      const recall = await memory.recall({ text: "What language?", mode: "strict" });
      expect(recall.items.join("\n")).toContain("TypeScript");
      expect(recall.text).toContain("TypeScript");
    } finally {
      await memory.close();
    }
  });

  it("passes the documented sqlite options to createMemory", async () => {
    let received: unknown;
    const memory = await createLongMemoryProvider(
      { store: "sqlite", db_path: "./longmemory.db", tenant_id: "acme", user_id: "alice" },
      async () => ({
        createMemory: async (options: unknown) => {
          received = options;
          return { ingest: async () => ({}), recall: async () => ({ items: [] }), close: async () => {} };
        },
      }),
    );
    try {
      await memory.ingest({ user_id: "alice", text: "I prefer TypeScript" });
      expect(received).toEqual({ store: "sqlite", db_path: "./longmemory.db", tenant_id: "acme", user_id: "alice" });
    } finally {
      await memory.close();
    }
  });
});
