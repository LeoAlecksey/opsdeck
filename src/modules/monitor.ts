/**
 * Monitoring board: CPU, load, memory, disk and uptime of chosen SSH hosts at a glance.
 * Each host is probed over ssh by key (never asks for a password) or over a session already open
 * in OpsDeck; the connection is kept for the next refresh. Linux hosts only (/proc).
 */
import { invoke } from "./ipc";
import { helpBtn } from "./help-btn";
import { icon } from "./icons";
import { isWindows } from "./themes";
import { ask, esc } from "./ui";
import { natCmp } from "./natsort";
import { newLife } from "./life";

type SshHost = { id: string; name: string; group: string; host: string; user: string };
type ConfigHost = { alias: string; group: string; hostname: string; user: string };
type Stats = {
  host: string; cpu: number | null; cores: number; load: [number, number, number] | null;
  mem_used: number; mem_total: number; swap_used: number; swap_total: number;
  disk_mount: string; disk_used: number; disk_total: number; uptime: number;
};
/** a host that can be put on the board */
export type Target = { key: string; name: string; group: string; addr: string };
type State = { stats?: Stats; error?: string; at?: number; busy?: boolean };

const KEY_HOSTS = "opsdeck.mon.hosts", KEY_EVERY = "opsdeck.mon.every", KEY_FOLDED = "opsdeck.mon.folded", KEY_PCT = "opsdeck.mon.pct", KEY_MANUAL = "opsdeck.mon.manual";
const PARALLEL = 6;
const get = (k: string) => { try { return localStorage.getItem(k); } catch { return null; } };
const set = (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* ignore */ } };

export const pct = (used: number, total: number) => (total ? (100 * used) / total : 0);
export const level = (p: number) => (p >= 90 ? "bad" : p >= 75 ? "warn" : "ok");
export const gb = (b: number) => (b >= 1e12 ? `${(b / 1e12).toFixed(1)} TB` : `${(b / 1e9).toFixed(1)} GB`);
export const uptime = (s: number) => (s >= 86400 ? `${Math.floor(s / 86400)}д ${Math.floor((s % 86400) / 3600)}ч` : `${Math.floor(s / 3600)}ч ${Math.floor((s % 3600) / 60)}м`);
/** The worst of CPU, load per core, memory and disk: the colour of the whole card. */
export function worst(s: Stats): "ok" | "warn" | "bad" {
  const ps = [s.cpu ?? 0, s.load && s.cores ? (100 * s.load[0]) / s.cores : 0, pct(s.mem_used, s.mem_total), pct(s.disk_used, s.disk_total)];
  return level(Math.max(...ps));
}

/** OpsDeck profiles and ~/.ssh/config hosts (wildcards are not hosts). */
export function targets(list: { hosts: SshHost[]; config: ConfigHost[] }): Target[] {
  return [
    ...list.hosts.map((h) => ({ key: `id:${h.id}`, name: h.name, group: h.group, addr: `${h.user ? h.user + "@" : ""}${h.host}` })),
    ...list.config.filter((c) => !/[*?!]/.test(c.alias)).map((c) => ({ key: `alias:${c.alias}`, name: c.alias, group: c.group, addr: `${c.user ? c.user + "@" : ""}${c.hostname || c.alias}` })),
  ];
}

export function mountMonitor(root: HTMLElement) {
  // the section can be turned off: then its timer and window listeners go with it
  const life = newLife();
  root.innerHTML = `
    <div class="page mon">
      <div class="page-head">
        <h2>Мониторинг ${helpBtn("monitor")}</h2>
        <div class="row">
          <label class="inline">Обновлять <select class="mon-every">
            <option value="15">каждые 15 с</option><option value="30">каждые 30 с</option><option value="60">каждую минуту</option><option value="300">каждые 5 мин</option><option value="0">вручную</option>
          </select></label>
          <label class="check muted" title="Показывать RAM и диск в процентах вместо гигабайт"><input type="checkbox" class="mon-pct" /> %</label>
          <button class="ghost" data-a="refresh" title="Обновить сейчас">${icon("refresh", 16)}</button>
          <button class="primary" data-a="pick">${icon("plus", 16)} Хосты</button>
        </div>
      </div>
      <div class="mon-board"></div>
      <dialog class="mon-pick">
        <form method="dialog">
          <h3>Хосты на доске</h3>
          <input class="mon-filter" placeholder="фильтр…" spellcheck="false" />
          <div class="mon-pick-list"></div>
          <p class="muted hint">Профили из раздела SSH и хосты из ~/.ssh/config. Метрики снимаются по ssh с удалённых машин под Linux; пароль доска не спрашивает, нужен вход по ключу (ssh-copy-id или ssh-agent). ${isWindows() ? "На Windows общее соединение с открытой вкладкой не работает, поэтому ключ обязателен." : "Либо держите сессию с этим хостом открытой в OpsDeck."}</p>
          <div class="actions"><button value="cancel" formnovalidate>Отмена</button><button value="ok" class="primary">Готово</button></div>
        </form>
      </dialog>
    </div>`;

  const board = root.querySelector<HTMLElement>(".mon-board")!;
  const every = root.querySelector<HTMLSelectElement>(".mon-every")!;
  const pick = root.querySelector<HTMLDialogElement>(".mon-pick")!;
  const pickList = pick.querySelector<HTMLElement>(".mon-pick-list")!;
  const pickFilter = pick.querySelector<HTMLInputElement>(".mon-filter")!;
  let all: Target[] = [];
  let chosen: string[] = (() => { try { return JSON.parse(get(KEY_HOSTS) ?? "[]"); } catch { return []; } })();
  const state = new Map<string, State>();
  let timer = 0;

  every.value = get(KEY_EVERY) ?? "30";
  every.onchange = () => { set(KEY_EVERY, every.value); schedule(); };

  async function loadTargets() {
    const list = await invoke<{ hosts: SshHost[]; config: ConfigHost[] }>("ssh_list").catch(() => ({ hosts: [], config: [] }));
    all = targets(list);
  }

  const shown = () => chosen.map((k) => all.find((t) => t.key === k)).filter((t): t is Target => !!t);
  // folded groups: only a summary, and their hosts are not polled
  const folded = new Set<string>((() => { try { return JSON.parse(get(KEY_FOLDED) ?? "[]") as string[]; } catch { return []; } })());
  const polled = () => shown().filter((t) => !folded.has(t.group));
  const saveChosen = () => set(KEY_HOSTS, JSON.stringify(chosen));
  const pctCb = root.querySelector<HTMLInputElement>(".mon-pct")!;
  pctCb.checked = get(KEY_PCT) === "1";
  let asPct = pctCb.checked;
  /** Hosts inside a group go by name until the board is rearranged by hand; then the chosen order wins. */
  let manualOrder = get(KEY_MANUAL) === "1";
  pctCb.onchange = () => { asPct = pctCb.checked; set(KEY_PCT, asPct ? "1" : "0"); draw(); };

  function card(t: Target) {
    const st = state.get(t.key) ?? {};
    const s = st.stats;
    // name and address on their own lines: a long name used to squeeze both out of sight
    const addr = s?.host && s.host !== t.name ? s.host : t.addr;
    const head = `<div class="mon-head"><span class="mon-dot ${st.error ? "bad" : s ? worst(s) : "idle"}"></span>
      <span class="mon-title"><b title="${esc(t.name)}">${esc(t.name)}</b><span class="muted mon-addr" title="${esc(addr)}">${esc(addr)}</span></span>
      ${st.busy ? `<span class="muted mon-busy">…</span>` : ""}<button class="icon mon-x" data-rm="${esc(t.key)}" title="Убрать с доски (профиль SSH остаётся)">${icon("close", 12)}</button></div>`;
    if (st.error) return `<div class="mon-card bad" data-k="${esc(t.key)}">${head}<p class="mon-err">${esc(st.error)}</p></div>`;
    if (!s) return `<div class="mon-card" data-k="${esc(t.key)}">${head}<p class="muted">опрашиваю…</p></div>`;
    const bar = (label: string, p: number, text: string) =>
      `<div class="mon-row ${level(p)}"><span>${label}</span><i class="mon-bar"><i style="width:${Math.min(100, p).toFixed(0)}%"></i></i><span class="mon-val">${text}</span></div>`;
    const mem = pct(s.mem_used, s.mem_total), disk = pct(s.disk_used, s.disk_total);
    // "в процентах" in the bar: for a quick look the share matters more than the gigabytes
    const sizes = (used: number, total: number, p: number) => (asPct ? `${p.toFixed(0)}%` : `${gb(used)} / ${gb(total)}`);
    return `<div class="mon-card ${worst(s)}" data-k="${esc(t.key)}">${head}
      ${s.cpu !== null ? bar("CPU", s.cpu, `${s.cpu.toFixed(0)}%`) : `<div class="mon-row"><span>CPU</span><span class="muted">…</span></div>`}
      ${s.load ? `<div class="mon-row ${level(s.cores ? (100 * s.load[0]) / s.cores : 0)}" title="load average 1/5/15 мин"><span>load</span><span class="mon-val">${s.load.map((x) => x.toFixed(2)).join(" ")} <span class="muted">/${s.cores}</span></span></div>` : ""}
      ${bar("RAM", mem, sizes(s.mem_used, s.mem_total, mem))}
      ${s.disk_total ? bar(esc(s.disk_mount || "/"), disk, sizes(s.disk_used, s.disk_total, disk)) : ""}
      <div class="mon-foot muted"><span>up ${uptime(s.uptime)}</span>${st.at ? `<span>${new Date(st.at).toLocaleTimeString()}</span>` : ""}</div>
    </div>`;
  }

  function draw() {
    const list = shown();
    if (!list.length) {
      board.innerHTML = `<p class="muted mon-empty">${all.length ? "Добавьте хосты на доску — кнопка «＋ Хосты»." : "Хостов пока нет — добавьте их в разделе SSH или в ~/.ssh/config."}</p>`;
      return;
    }
    const groups = new Map<string, Target[]>();
    for (const t of list) groups.set(t.group, [...(groups.get(t.group) ?? []), t]);
    board.innerHTML = [...groups.entries()].sort(([a], [b]) => natCmp(a, b)).map(([g, tsRaw]) => {
      const ts = manualOrder ? tsRaw : [...tsRaw].sort((a, b) => natCmp(a.name, b.name));
      const fold = folded.has(g);
      // a folded group still says how it was last time: count of hosts by colour
      const tally = { bad: 0, warn: 0, ok: 0 };
      for (const t of ts) { const st = state.get(t.key); const l = st?.error ? "bad" : st?.stats ? worst(st.stats) : null; if (l) tally[l]++; }
      const sum = (["bad", "warn", "ok"] as const).filter((l) => tally[l]).map((l) => `<span class="mon-tally"><span class="mon-dot ${l}"></span>${tally[l]}</span>`).join("");
      return `<section class="mon-group${fold ? " folded" : ""}" data-g="${esc(g)}">
        <div class="mon-ghead"><button class="ghost mon-fold" data-fold title="${fold ? "Развернуть" : "Свернуть"}">${fold ? "▸" : "▾"}</button>
          <span class="side-head small">${esc(g || "Без группы")}</span><span class="muted">${ts.length}</span>${fold ? sum : ""}
          <span class="spacer"></span><button class="icon mon-x" data-rmg title="Убрать группу с доски (профили SSH остаются)">${icon("close", 12)}</button></div>
        ${fold ? "" : `<div class="mon-grid" style="--cols:${Math.min(ts.length, 4)}">${ts.map(card).join("")}</div>`}</section>`;
    }).join("");
  }

  async function probe(t: Target) {
    const st = state.get(t.key) ?? {};
    if (st.busy) return;
    state.set(t.key, { ...st, busy: true });
    queueCard(t);
    try {
      const stats = await invoke<Stats>("mon_probe", { target: t.key });
      state.set(t.key, { stats, at: Date.now() });
    } catch (e) {
      state.set(t.key, { error: String(e), at: Date.now() });
    }
    queueCard(t);
  }

  // Один ответ — одна карточка: раньше каждый probe перестраивал всю доску, и за цикл
  // с N хостами это было N полных innerHTML. Карточки копятся и обновляются одним кадром.
  let cardFrame = 0;
  const dirtyCards = new Set<string>();
  function queueCard(t: Target) {
    dirtyCards.add(t.key);
    if (cardFrame) return;
    cardFrame = requestAnimationFrame(() => {
      cardFrame = 0;
      const keys = [...dirtyCards];
      dirtyCards.clear();
      if (root.hidden) return;
      const visible = shown();
      let structureChanged = false;
      for (const key of keys) {
        const el = board.querySelector<HTMLElement>(`.mon-card[data-k="${CSS.escape(key)}"]`);
        const target = visible.find((x) => x.key === key);
        if (!target) continue;
        // no card means the group is folded now: its summary (tally) needs the full pass
        if (!el) { structureChanged = true; continue; }
        el.outerHTML = card(target);
      }
      if (structureChanged) draw();
    });
  }

  /** All hosts, a few at a time. */
  async function refresh() {
    if (root.hidden || document.hidden) return;
    const queue = polled();
    draw();
    await Promise.all(Array.from({ length: Math.min(PARALLEL, queue.length) }, async () => {
      for (let t = queue.shift(); t; t = queue.shift()) await probe(t);
    }));
  }

  function schedule() {
    clearInterval(timer);
    const sec = Number(every.value);
    if (sec > 0) timer = window.setInterval(refresh, sec * 1000);
  }

  function drawPick() {
    const q = pickFilter.value.trim().toLowerCase();
    const list = all.filter((t) => !q || [t.name, t.addr, t.group].join(" ").toLowerCase().includes(q));
    pickList.innerHTML = list.length ? list.map((t) => `
      <label class="check"><input type="checkbox" data-k="${esc(t.key)}" ${chosen.includes(t.key) ? "checked" : ""} />
        <b>${esc(t.name)}</b> <span class="muted">${esc(t.addr)}${t.group ? ` · ${esc(t.group)}` : ""}${t.key.startsWith("alias:") ? " · ~/.ssh/config" : ""}</span></label>`).join("")
      : `<p class="muted">Ничего не найдено.</p>`;
  }
  pickFilter.oninput = drawPick;
  pickList.addEventListener("change", (e) => {
    const k = (e.target as HTMLInputElement).dataset.k;
    if (!k) return;
    chosen = (e.target as HTMLInputElement).checked ? [...chosen.filter((x) => x !== k), k] : chosen.filter((x) => x !== k);
  });
  let before: string[] = [];
  root.querySelector<HTMLElement>("[data-a=pick]")!.onclick = async () => {
    await loadTargets();
    before = [...chosen];
    pickFilter.value = "";
    drawPick();
    pick.showModal();
  };
  pick.addEventListener("close", () => {
    if (pick.returnValue !== "ok") { chosen = before; return; }
    saveChosen();
    refresh();
  });
  root.querySelector<HTMLElement>("[data-a=refresh]")!.onclick = () => refresh();

  // Cards are dragged to reorder the board; the order is what `chosen` holds, so it survives a restart.
  let dragKey: string | null = null;
  board.addEventListener("pointerdown", (e) => {
    const card = (e.target as HTMLElement).closest<HTMLElement>(".mon-card");
    if (!card || (e.target as HTMLElement).closest("button") || e.button !== 0) return;
    const key = card.dataset.k!;
    const sx = e.clientX, sy = e.clientY;
    let moved = false;
    const move = (ev: PointerEvent) => {
      if (!moved) {
        if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < 8) return;
        moved = true;
        dragKey = key;
        card.classList.add("dragging");
        document.body.style.userSelect = "none";
      }
      const over = (document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null)?.closest<HTMLElement>(".mon-card");
      board.querySelectorAll(".mon-card.drop").forEach((x) => x.classList.remove("drop"));
      if (over && over.dataset.k !== key) over.classList.add("drop");
    };
    const up = (ev: PointerEvent) => {
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", up);
      document.body.style.userSelect = "";
      card.classList.remove("dragging");
      board.querySelectorAll(".mon-card.drop").forEach((x) => x.classList.remove("drop"));
      if (!moved) return;
      const target = (document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null)?.closest<HTMLElement>(".mon-card");
      dragKey = null;
      if (!target || target.dataset.k === key) return;
      const to = target.dataset.k!;
      chosen = chosen.filter((k) => k !== key);
      const at = chosen.indexOf(to);
      chosen.splice(at < 0 ? chosen.length : at, 0, key);
      manualOrder = true;
      set(KEY_MANUAL, "1");
      saveChosen();
      draw();
    };
    life.on(document, "pointermove", move);
    life.on(document, "pointerup", up);
  });

  board.addEventListener("click", async (e) => {
    if (dragKey) return; // the click that ends a drag is not a click on the card
    const el = e.target as HTMLElement;
    const sec = el.closest<HTMLElement>(".mon-group");
    const g = sec?.dataset.g ?? "";
    const rm = el.closest<HTMLElement>("[data-rm]")?.dataset.rm;
    if (rm) {
      chosen = chosen.filter((k) => k !== rm);
      state.delete(rm);
      saveChosen();
      return draw();
    }
    if (el.closest("[data-rmg]") && sec) {
      const keys = shown().filter((t) => t.group === g).map((t) => t.key);
      if ((await ask("Убрать группу", `Убрать с доски группу «${g || "Без группы"}» (${keys.length} хост.)? Профили SSH не удаляются.`, { ok: "Убрать", danger: true })) === null) return;
      chosen = chosen.filter((k) => !keys.includes(k));
      keys.forEach((k) => state.delete(k));
      saveChosen();
      return draw();
    }
    if (el.closest("[data-fold]") && sec) {
      folded.has(g) ? folded.delete(g) : folded.add(g);
      set(KEY_FOLDED, JSON.stringify([...folded]));
      draw();
      // unfolded: its hosts are fresh again at once
      if (!folded.has(g)) for (const t of shown().filter((x) => x.group === g)) probe(t);
    }
  });

  life.on(window, "view-shown", async (e) => {
    if ((e as CustomEvent).detail !== "monitor") return;
    await loadTargets();
    refresh();
  });
  life.on(document, "visibilitychange", () => { if (!document.hidden && !root.hidden) refresh(); });
  schedule();
  return () => { life.dispose(); clearInterval(timer); };
}
