/** The pipeline graph in the IDE: a column per stage, a card per job, coloured by what would run. */
import { stringify } from "yaml";
import { icon } from "./icons";
import { comparePlans, diffPlans, levels, missingVars, plan, type Job, type Pipeline, type Planned, type RunCtx, type Status } from "./pipeline";
import { copyText, esc, toast } from "./ui";

export type PipeView = {
  el: HTMLElement;
  /**
   * Draw the pipeline; `branches` fills the branch list, `onOpen` opens the job where it is declared,
   * `loadBranch` reads the same CI files from another branch for an honest comparison.
   */
  show(p: Pipeline, opts: {
    branches: string[];
    /** tags of the repository, newest first: `$CI_COMMIT_TAG` rules can be checked against a real one */
    tags?: string[];
    defaultBranch: string;
    onOpen: (job: Job) => void;
    onAi: (text: string) => void;
    onRefresh?: () => void | Promise<void>;
    loadBranch?: (branch: string) => Promise<Pipeline | null>;
  }): void;
  /** Stop timers and late branch reads after the IDE section is unmounted. */
  dispose(): void;
};

const STATUS_LABEL: Record<Status, string> = { run: "запустится", manual: "вручную", skip: "не запустится", unknown: "неизвестно" };
const EVENTS: [RunCtx["event"], string][] = [["push", "push в ветку"], ["merge_request", "merge request / PR"], ["tag", "тег"], ["schedule", "по расписанию"], ["manual", "запуск вручную"]];

/** Columns: the stages of GitLab, or the levels of the needs graph for GitHub. */
export function columns(p: Pipeline): { title: string; jobs: Job[] }[] {
  if (p.kind === "github") return levels(p.jobs).map((jobs, i) => ({ title: i === 0 ? "сразу" : `уровень ${i + 1}`, jobs }));
  const order = new Map(p.stages.map((s, i) => [s, i]));
  const cols = p.stages.map((title) => ({ title, jobs: [] as Job[] }));
  for (const j of p.jobs) {
    const i = order.get(j.stage);
    if (i !== undefined) cols[i].jobs.push(j);
  }
  return cols.filter((c) => c.jobs.length);
}

/** The YAML a person wants to read: the merged job without internals the parser added. */
function jobYaml(job: Job): string {
  try {
    return stringify(job.config ?? {}, { lineWidth: 0, aliasDuplicateObjects: false }).trimEnd();
  } catch {
    return job.raw ?? "";
  }
}

const matrixText = (job: Job): string => (job.matrix ?? []).map((m) => Object.entries(m.axes)
  .map(([k, v]) => `${k}: ${v.join(", ")}`).join(" · ")).join("; ");

export function mountPipeline(el: HTMLElement): PipeView {
  el.classList.add("pipe");
  el.innerHTML = `
    <div class="pipe-bar">
      <label class="inline">Событие <select class="pipe-event">${EVENTS.map(([v, l]) => `<option value="${v}">${esc(l)}</option>`).join("")}</select></label>
      <label class="inline pipe-branch-l"><span class="pipe-branch-label">Ветка</span> <input class="pipe-branch" list="pipe-branches" spellcheck="false" /></label>
      <datalist id="pipe-branches"></datalist>
      <label class="inline pipe-target-l" hidden title="Целевая ветка merge request">Целевая <input class="pipe-target" list="pipe-branches" spellcheck="false" /></label>
      <label class="inline pipe-tag-l" hidden>Тег <input class="pipe-tag" list="pipe-tags" placeholder="v1.2.0" spellcheck="false" /></label>
      <datalist id="pipe-tags"></datalist>
      <input class="pipe-find" placeholder="найти задачу…" spellcheck="false" title="Фильтр по имени задачи" />
      <span class="spacer"></span>
      <button class="ghost pipe-refresh" data-a="refresh" title="Перечитать CI-файлы и перестроить граф">${icon("refresh", 14)}</button>
      <button class="ghost pipe-opts-btn" data-a="opts" title="Изменённые файлы, переменные и сравнение веток">Параметры</button>
    </div>
    <div class="pipe-opts" hidden>
      <label class="inline" title="Для rules:changes и on: paths — по одному пути в строке или через запятую; пусто = неизвестно">Изменены <input class="pipe-changes" placeholder="src/**, README.md" spellcheck="false" /></label>
      <label class="inline" title="Переменные проекта из файла не видны — задайте нужные вручную">Переменные <input class="pipe-vars" placeholder="DEPLOY=1, ENV=prod" spellcheck="false" /></label>
      <label class="inline" title="Сравнить с другой веткой: её CI-файлы читаются из git, если они есть"><input type="checkbox" class="pipe-cmp" /> сравнить с</label>
      <input class="pipe-branch2" list="pipe-branches" spellcheck="false" hidden />
      <span class="pipe-cmp-note muted"></span>
    </div>
    <div class="pipe-sum"></div>
    <div class="pipe-body">
      <div class="pipe-graph"></div>
      <aside class="pipe-detail" hidden></aside>
    </div>
    <div class="pipe-note muted"></div>`;

  const $ = <T extends HTMLElement = HTMLElement>(s: string) => el.querySelector<T>(s)!;
  const eventSel = $<HTMLSelectElement>(".pipe-event"), branchIn = $<HTMLInputElement>(".pipe-branch"), tagIn = $<HTMLInputElement>(".pipe-tag");
  const branchLabel = $(".pipe-branch-label"), targetIn = $<HTMLInputElement>(".pipe-target");
  const changesIn = $<HTMLInputElement>(".pipe-changes"), varsIn = $<HTMLInputElement>(".pipe-vars");
  const cmpCb = $<HTMLInputElement>(".pipe-cmp"), branch2 = $<HTMLInputElement>(".pipe-branch2");
  const findIn = $<HTMLInputElement>(".pipe-find"), optsBtn = $<HTMLElement>("[data-a=opts]"), optsBox = $(".pipe-opts");
  const refreshBtn = $<HTMLButtonElement>("[data-a=refresh]"), cmpNote = $(".pipe-cmp-note");
  const graph = $(".pipe-graph"), sum = $(".pipe-sum"), note = $(".pipe-note"), side = $(".pipe-detail");
  let pipeline: Pipeline | null = null;
  let opts: Parameters<PipeView["show"]>[1] | null = null;
  /** the job whose card is open: it survives a redraw and shows the new status */
  let openJob: string | null = null;
  const collapsed = new Set<string>();
  const statusFilter = new Set<Status>();
  let search = "";
  /** the other branch's pipeline, when it could be read from git */
  let other: Pipeline | null = null;
  let otherBranch = "";
  let otherLoading = false;
  let otherError = "";
  let otherSeq = 0;
  let disposed = false;
  const otherCache = new Map<string, Pipeline | null>();

  const list = (s: string) => s.split(/[\n,]/).map((x) => x.trim()).filter(Boolean);
  const vars = () => Object.fromEntries(list(varsIn.value).map((kv) => { const i = kv.indexOf("="); return i < 0 ? [kv, "true"] : [kv.slice(0, i).trim(), kv.slice(i + 1).trim()]; }));
  const ctx = (branch: string): RunCtx => ({
    event: eventSel.value as RunCtx["event"],
    branch, tag: tagIn.value.trim() || undefined,
    targetBranch: targetIn.value.trim() || undefined,
    changes: changesIn.value.trim() ? list(changesIn.value) : undefined,
    vars: vars(), defaultBranch: opts?.defaultBranch || "main",
  });
  const branchNow = () => branchIn.value || opts?.defaultBranch || "main";

  /** Read the compared branch: its own CI files, not this working copy with another name. */
  async function syncOther(force = false) {
    const branch = branch2.value.trim();
    if (!cmpCb.checked || !branch) {
      other = null; otherBranch = ""; otherLoading = false; otherError = ""; cmpNote.textContent = "";
      return;
    }
    const load = opts?.loadBranch;
    if (!load) { // no git: the old same-file comparison still shows what the context changes
      other = null; otherBranch = branch; otherLoading = false;
      otherError = ""; cmpNote.textContent = "CI-файлы другой ветки недоступны — сравнивается тот же файл";
      return;
    }
    if (!force && otherBranch === branch && (other || otherLoading)) return;
    if (otherCache.has(branch)) {
      other = otherCache.get(branch)!; otherBranch = branch; otherLoading = false;
      otherError = other ? "" : `в ветке ${branch} нет CI-файлов`;
      cmpNote.textContent = otherError;
      return;
    }
    const seq = ++otherSeq;
    otherLoading = true; otherError = ""; otherBranch = branch; other = null;
    cmpNote.textContent = `читаю CI-файлы ветки ${branch}…`;
    draw();
    try {
      const p = await load(branch);
      if (seq !== otherSeq || disposed) return;
      otherCache.set(branch, p);
      other = p; otherLoading = false;
      otherError = p ? "" : `в ветке ${branch} нет CI-файлов`;
    } catch (e) {
      if (seq !== otherSeq || disposed) return;
      other = null; otherLoading = false;
      otherError = `ветка ${branch}: ${String(e)}`;
    }
    cmpNote.textContent = otherError;
    draw();
  }

  function markSelected() {
    for (const card of graph.querySelectorAll<HTMLElement>(".pipe-job"))
      card.classList.toggle("selected", card.dataset.job === openJob);
  }

  /** Ancestors and descendants of a card: the chain a job belongs to, without drawing arrows. */
  function highlightChain(name: string | null) {
    const cards = [...graph.querySelectorAll<HTMLElement>(".pipe-job")];
    if (!name || !pipeline) {
      for (const c of cards) c.classList.remove("chain", "chain-far");
      return;
    }
    const byName = new Map(pipeline.jobs.map((j) => [j.name, j]));
    const up = new Set<string>();
    const stack = [name];
    while (stack.length) {
      const n = stack.pop()!;
      for (const d of byName.get(n)?.needs ?? []) if (!up.has(d)) { up.add(d); stack.push(d); }
    }
    const down = new Set<string>();
    const queue = [name];
    while (queue.length) {
      const n = queue.pop()!;
      for (const j of pipeline.jobs) if (j.needs.includes(n) && !down.has(j.name)) { down.add(j.name); queue.push(j.name); }
    }
    for (const c of cards) {
      const n = c.dataset.job!;
      const rel = n === name || up.has(n) || down.has(n);
      c.classList.toggle("chain", rel);
      c.classList.toggle("chain-far", !rel);
    }
  }

  function applyFilter() {
    const q = search.trim().toLowerCase();
    for (const card of graph.querySelectorAll<HTMLElement>(".pipe-job")) {
      const status = (["run", "manual", "skip", "unknown"] as Status[]).find((s) => card.classList.contains(s));
      const hit = !q || (card.dataset.job ?? "").toLowerCase().includes(q);
      const shown = hit && (!statusFilter.size || (!!status && statusFilter.has(status)));
      card.classList.toggle("pipe-hide", !shown);
    }
  }

  const cardOf = (name: string) => [...graph.querySelectorAll<HTMLElement>(".pipe-job")].find((c) => c.dataset.job === name) ?? null;

  function draw() {
    if (disposed || !pipeline || !opts) return;
    const p = pipeline;
    const keep = { left: graph.scrollLeft, top: graph.scrollTop };
    tagIn.closest("label")!.hidden = eventSel.value !== "tag";
    branchIn.closest("label")!.hidden = eventSel.value === "tag";
    const mr = eventSel.value === "merge_request";
    // a merge request compares a source branch with a target one: the second is part of the condition
    branchLabel.textContent = mr ? "Исходная" : "Ветка";
    targetIn.closest("label")!.hidden = !mr;
    branch2.hidden = !cmpCb.checked;
    optsBtn.classList.toggle("on", !optsBox.hidden || !!changesIn.value || !!varsIn.value || cmpCb.checked);

    const planned = plan(p, ctx(branchNow()));
    const byName = new Map(planned.map((x) => [x.job.name, x]));
    const comparing = cmpCb.checked && !!branch2.value.trim();
    const otherPlanned = comparing
      ? (opts.loadBranch
        ? (other && otherBranch === branch2.value.trim() ? plan(other, ctx(branch2.value.trim())) : null)
        : plan(p, ctx(branch2.value.trim())))
      : null;
    const changed = otherPlanned ? new Map(comparePlans(planned, otherPlanned).map((d) => [d.name, d])) : null;
    const n = (s: Status) => planned.filter((x) => x.status === s).length;
    const diffCount = changed?.size ?? 0;

    sum.innerHTML = (["run", "manual", "skip", "unknown"] as Status[])
      .filter((s) => n(s))
      .map((s) => `<button class="pipe-stat ${s}${statusFilter.has(s) ? " on" : ""}" data-status="${s}" title="Показать только эти задачи">${n(s)} ${esc(STATUS_LABEL[s])}</button>`)
      .join("")
      + (comparing
        ? ` <span class="pipe-cmp-sum">· <b>${esc(branch2.value)}</b> ${otherPlanned ? `${diffCount ? `<span class="pipe-cmp-count">различий: ${diffCount}</span>` : "так же"}` : otherLoading ? "читаю…" : otherError ? "не прочитано" : "нет данных"}</span>`
        : "")
      + (statusFilter.size ? ` <button class="ghost pipe-reset" data-a=reset>сбросить фильтр</button>` : "");

    graph.innerHTML = columns(p).map((col) => `
      <section class="pipe-col${collapsed.has(col.title) ? " collapsed" : ""}">
        <h4 title="Свернуть или развернуть стадию">${esc(col.title)}<span class="muted">${col.jobs.length}</span></h4>
        <div class="pipe-col-jobs">
        ${col.jobs.map((j) => {
          const pl = byName.get(j.name)!;
          const d = changed?.get(j.name);
          // a div, not a button: in Chromium a button does not grow to a second line and centres its content
          return `<div class="pipe-job ${pl.status}${j.name === openJob ? " selected" : ""}" role="button" tabindex="0" data-job="${esc(j.name)}" title="${esc(pl.reason || STATUS_LABEL[pl.status])}">
            <span class="pipe-name">${esc(j.name)}${j.parallel && j.parallel > 1 ? ` <span class="muted">×${j.parallel}</span>` : ""}</span>
            ${j.needs.length ? `<span class="pipe-needs muted">← ${j.needs.map((d) => `<span class="pipe-dep" data-dep="${esc(d)}" title="Перейти к ${esc(d)}">${esc(d)}</span>`).join(", ")}</span>` : ""}
            ${j.trigger ? `<span class="pipe-needs muted">⇢ ${esc(j.trigger)}</span>` : ""}
            ${d ? `<span class="pipe-diff">${esc(d.from ? STATUS_LABEL[d.from] : "нет")} → ${esc(d.to ? STATUS_LABEL[d.to] : "нет")}</span>` : ""}
          </div>`;
        }).join("")}
        </div>
      </section>`).join("") || `<p class="muted pad">В файле нет задач.</p>`;

    const notes: string[] = [];
    if (p.unresolved.length) notes.push(`не раскрыты include: ${p.unresolved.join(", ")} — их задачи не показаны`);
    if (p.errors.length) notes.push(p.errors.join("; "));
    if (comparing && opts.loadBranch) {
      if (otherError) notes.push(`сравнение: ${otherError}`);
      else if (otherPlanned) {
        const otherNames = new Set(otherPlanned.map((x) => x.job.name));
        const hereNames = new Set(planned.map((x) => x.job.name));
        const onlyHere = planned.filter((x) => !otherNames.has(x.job.name)).map((x) => x.job.name);
        const onlyThere = otherPlanned.filter((x) => !hereNames.has(x.job.name)).map((x) => x.job.name);
        const sample = (names: string[]) => names.slice(0, 8).join(", ") + (names.length > 8 ? "…" : "");
        if (onlyHere.length) notes.push(`только здесь: ${sample(onlyHere)}`);
        if (onlyThere.length) notes.push(`только в ${branch2.value}: ${sample(onlyThere)}`);
      }
    }
    const miss = missingVars(p, ctx(branchNow()));
    if (miss.length) notes.push(`в условиях есть переменные проекта: ${miss.slice(0, 8).join(", ")}${miss.length > 8 ? "…" : ""} — задайте нужные в поле «Переменные», иначе они считаются пустыми`);
    if (n("unknown")) notes.push("«неизвестно» — условие зависит от того, чего нет в файле (переменные проекта, список изменений, exists:)");
    notes.push("это разбор файла, а не сам сервер: переменные проекта, защищённые ветки и дочерние пайплайны здесь не видны");
    note.textContent = notes.join(" · ");

    for (const card of graph.querySelectorAll<HTMLElement>(".pipe-job")) {
      const job = p.jobs.find((j) => j.name === card.dataset.job);
      if (!job) continue;
      const pick = (name: string, scroll: boolean) => {
        const target = p.jobs.find((j) => j.name === name);
        const pl = byName.get(name);
        if (!target || !pl) return;
        openJob = name;
        markSelected();
        showJob(target, pl);
        if (scroll) cardOf(name)?.scrollIntoView({ block: "nearest", inline: "center", behavior: "smooth" });
      };
      card.onclick = () => pick(job.name, false);
      card.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(job.name, false); } };
      card.onmouseenter = () => highlightChain(job.name);
      card.onmouseleave = () => highlightChain(null);
      card.querySelectorAll<HTMLElement>(".pipe-dep").forEach((dep) => {
        dep.onclick = (e) => { e.stopPropagation(); pick(dep.dataset.dep!, true); };
      });
    }
    for (const head of graph.querySelectorAll<HTMLElement>(".pipe-col h4")) {
      head.onclick = () => {
        const section = head.closest<HTMLElement>(".pipe-col")!;
        const title = section.querySelector("h4")!.childNodes[0]?.textContent?.trim() ?? "";
        if (collapsed.has(title)) collapsed.delete(title); else collapsed.add(title);
        section.classList.toggle("collapsed", collapsed.has(title));
      };
    }
    for (const chip of sum.querySelectorAll<HTMLElement>(".pipe-stat")) {
      chip.onclick = () => {
        const s = chip.dataset.status as Status;
        if (statusFilter.has(s)) statusFilter.delete(s); else statusFilter.add(s);
        draw();
      };
    }
    sum.querySelector<HTMLElement>("[data-a=reset]")?.addEventListener("click", () => { statusFilter.clear(); draw(); });
    applyFilter();
    graph.scrollLeft = keep.left;
    graph.scrollTop = keep.top;

    const still = openJob && p.jobs.find((j) => j.name === openJob);
    if (still) showJob(still, byName.get(still.name)!); else hideJob();
  }

  function hideJob() {
    side.hidden = true;
    side.innerHTML = "";
  }

  function showJob(job: Job, pl: Planned) {
    side.hidden = false;
    const yaml = jobYaml(job);
    const matrix = matrixText(job);
    side.innerHTML = `
      <div class="row pipe-detail-head"><b>${esc(job.name)}</b><span class="pipe-chip ${pl.status}">${esc(STATUS_LABEL[pl.status])}</span><span class="spacer"></span>
        <button class="icon" data-a="close" title="Закрыть">${icon("close", 14)}</button></div>
      <div class="row pipe-detail-acts">
        <button class="ghost" data-a="open" title="Открыть файл с выделенным блоком задачи">${icon("code", 14)}<span>Изменить</span></button>
        <button class="ghost" data-a="ai">⇢ AI</button>
      </div>
      <div class="muted">${esc(job.file)}:${job.line}${job.stage ? ` · стадия ${esc(job.stage)}` : ""}${job.image ? ` · ${esc(job.image)}` : ""}${job.extendsFrom.length ? ` · extends ${esc(job.extendsFrom.join(", "))}` : ""}</div>
      ${job.missingExtends?.length ? `<div class="warn">шаблон ${esc(job.missingExtends.join(", "))} не прочитан — часть конфига и условий неизвестна</div>` : ""}
      <div>${esc(pl.reason || "без условий — запускается всегда")}</div>
      ${job.needs.length ? `<div class="muted">ждёт: ${job.needs.map((d) => `<span class="pipe-dep" data-dep="${esc(d)}">${esc(d)}</span>`).join(", ")}</div>` : job.needsDeclared ? `<div class="muted">needs: [] — стартует сразу</div>` : ""}
      ${matrix ? `<div class="pipe-matrix"><span class="muted">матрица:</span> ${esc(matrix)}${job.parallel && job.parallel > 1 ? ` <b>×${job.parallel}</b>` : ""}</div>` : ""}
      <div class="pipe-yaml">
        <div class="row"><b>YAML</b><span class="spacer"></span>
          <button class="ghost" data-a="copy">Скопировать</button></div>
        <div class="muted pipe-yaml-note">эффективный конфиг: extends, !reference и default раскрыты</div>
        <pre>${esc(yaml)}</pre>
        ${job.raw ? `<details class="pipe-raw"><summary>исходный блок в файле</summary><pre>${esc(job.raw)}</pre></details>` : ""}
      </div>`;
    side.querySelector<HTMLElement>("[data-a=close]")!.onclick = () => { openJob = null; markSelected(); hideJob(); };
    side.querySelector<HTMLElement>("[data-a=open]")!.onclick = () => opts?.onOpen(job);
    side.querySelector<HTMLElement>("[data-a=copy]")!.onclick = () => { void copyText(yaml).then(() => toast("YAML скопирован")); };
    side.querySelector<HTMLElement>("[data-a=ai]")!.onclick = () => opts?.onAi(
      `Задача «${job.name}» из ${job.file} (${pipeline?.kind === "github" ? "GitHub Actions" : "GitLab CI"}), стадия ${job.stage || "—"}.\n` +
      `Для события «${eventSel.value}» и ветки «${branchNow()}» она ${STATUS_LABEL[pl.status]}: ${pl.reason}.\n\nОбъясни условие и как его изменить, чтобы задача вела себя иначе.`);
    for (const dep of side.querySelectorAll<HTMLElement>(".pipe-dep")) {
      dep.onclick = () => {
        const name = dep.dataset.dep!;
        const target = pipeline?.jobs.find((j) => j.name === name);
        const planned = pipeline && plan(pipeline, ctx(branchNow())).find((x) => x.job.name === name);
        if (!target || !planned) return;
        openJob = name;
        markSelected();
        showJob(target, planned);
        cardOf(name)?.scrollIntoView({ block: "nearest", inline: "center", behavior: "smooth" });
      };
    }
    markSelected();
  }

  // Always redraw a moment later, never straight away: leaving a field fires `change` on mousedown, and a
  // graph rebuilt between mousedown and mouseup would swallow the click on a job card.
  let timer = 0;
  const redraw = () => { clearTimeout(timer); timer = window.setTimeout(draw, 120); };
  for (const c of [eventSel, branchIn, tagIn, targetIn, changesIn, varsIn]) {
    c.addEventListener("change", redraw);
    c.addEventListener("input", redraw);
  }
  eventSel.addEventListener("change", () => {
    // choosing «тег» with an empty field would skip every tag-only job for no visible reason
    if (eventSel.value === "tag" && !tagIn.value.trim() && opts?.tags?.length) tagIn.value = opts.tags[0];
  });
  findIn.addEventListener("input", () => { search = findIn.value; applyFilter(); });
  optsBtn.onclick = () => {
    optsBox.hidden = !optsBox.hidden;
    optsBtn.classList.toggle("on", !optsBox.hidden);
  };
  refreshBtn.onclick = async () => {
    if (!opts?.onRefresh) return;
    refreshBtn.disabled = true;
    try { await opts.onRefresh(); } finally { refreshBtn.disabled = false; }
  };
  cmpCb.addEventListener("change", () => {
    branch2.hidden = !cmpCb.checked;
    void syncOther(true).then(draw);
  });
  let otherTimer = 0;
  branch2.addEventListener("input", () => {
    clearTimeout(otherTimer);
    otherTimer = window.setTimeout(() => { void syncOther().then(draw); }, 250);
  });
  branch2.addEventListener("change", () => { void syncOther(true).then(draw); });

  return {
    el,
    dispose() {
      disposed = true;
      clearTimeout(timer);
      clearTimeout(otherTimer);
      otherSeq++;
    },
    show(p, o) {
      pipeline = p;
      opts = o;
      $("#pipe-branches").innerHTML = o.branches.map((b) => `<option value="${esc(b)}"></option>`).join("");
      $("#pipe-tags").innerHTML = (o.tags ?? []).map((t) => `<option value="${esc(t)}"></option>`).join("");
      if (!branchIn.value) branchIn.value = o.branches[0] ?? o.defaultBranch;
      if (!branch2.value) branch2.value = o.defaultBranch;
      if (!targetIn.value) targetIn.value = o.defaultBranch;
      openJob = null;
      // a new project or a reload must not leave cards hidden by an old search
      search = "";
      findIn.value = "";
      statusFilter.clear();
      collapsed.clear();
      hideJob();
      other = null; otherBranch = ""; otherLoading = false; otherError = ""; otherSeq++;
      otherCache.clear();
      draw();
      if (cmpCb.checked && branch2.value) void syncOther(true).then(draw);
    },
  };
}
