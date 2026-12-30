import { scalingRows } from "./k8s-scaling";
import { accessRows, type Binding, type Role } from "./k8s-rbac";
import { findMatches, replaceAllMatches, replaceMatch, stepMatch, type Match as FindRange } from "./yaml-find";
import { clampDrawerHeight } from "./k8s-pane";
import { storedKindId } from "./k8s-kind";
import { helpBtn } from "./help-btn";
import { icon } from "./icons";
import { newLife } from "./life";
import { locale, t } from "../i18n";
import { invoke } from "./ipc";
import { listen, UnlistenFn } from "@tauri-apps/api/event";
import { k8sLog, k8sLogEnd, k8sLogPods, k8sWatch } from "./events";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { ask, copyText, esc, toast } from "./ui";
import { age, detailsHtml, jsonPath, statusClass } from "./k8s-details";
import { decodeSecret } from "./secretval";
import { findProblems, isSystemNs, issueForAi, runChecks, type Finding, type Issue, type Snapshot } from "./k8s-issues";
import { bucketTitle, buckets, parseLogLine, type Bucket, type Level } from "./loghist";
import { registerProvider } from "./palette";
import { matches, parseSelector, type Term } from "./labelsel";
import { collectLabels, findLabels, pickedValues, toggleLabel, type LabelGroup } from "./labelpick";
import { RowsCache } from "./k8s-rows";
import type { OpenTerminalDetail } from "./terminal";

type CtxInfo = {
  file: string; source: string; label: string; context: string; cluster: string;
  user: string; namespace: string; current: boolean; server: string;
};
type Ctx = { file: string; context: string };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Obj = any;
/** `first: "desc"` — по такой колонке первый клик сортирует по убыванию (нагрузка, возраст):
 *  раньше это делали минусом в `sort`, и стрелка в шапке показывала противоположное. */
type Col = { h: string; v: (o: Obj) => string | number; sort?: (o: Obj) => string | number; cls?: (o: Obj) => string; html?: (o: Obj) => string; first?: "desc" };

// ---------- column helpers ----------

const ts = (s?: string) => (s ? Date.parse(s) : 0);
const name: Col = { h: "Имя", v: (o) => o.metadata.name };
const ns: Col = { h: "Namespace", v: (o) => o.metadata.namespace ?? "" };
const ageCol: Col = { h: "Возраст", v: (o) => age(o.metadata.creationTimestamp), sort: (o) => ts(o.metadata.creationTimestamp), first: "desc" };
const keys = (o: Obj) => (Array.isArray(o.dataKeys) ? o.dataKeys.length : Object.keys(o.data ?? {}).length + Object.keys(o.binaryData ?? {}).length);

function podStatus(p: Obj): string {
  if (p.metadata.deletionTimestamp) return "Terminating";
  for (const c of p.status?.initContainerStatuses ?? []) {
    const t = c.state?.terminated, w = c.state?.waiting;
    if (t && t.exitCode !== 0) return `Init:${t.reason ?? "Error"}`;
    if (w?.reason && w.reason !== "PodInitializing") return `Init:${w.reason}`;
  }
  let reason = p.status?.reason ?? p.status?.phase ?? "Unknown";
  for (const c of p.status?.containerStatuses ?? []) {
    if (c.state?.waiting?.reason) reason = c.state.waiting.reason;
    else if (c.state?.terminated?.reason && !c.ready) reason = c.state.terminated.reason;
  }
  return reason;
}
const ready = (have?: number, want?: number) => `${have ?? 0}/${want ?? 0}`;
const readyCls = (have?: number, want?: number) => ((have ?? 0) >= (want ?? 0) ? "ok" : "warn");
const nodeReady = (n: Obj) => {
  const c = (n.status?.conditions ?? []).find((c: Obj) => c.type === "Ready");
  const s = c?.status === "True" ? "Ready" : "NotReady";
  return n.spec?.unschedulable ? `${s},SchedulingDisabled` : s;
};

const argoSrc = (o: Obj) => o.spec?.source ?? o.spec?.sources?.[0] ?? {};
const argoSync = (o: Obj) => o.status?.sync?.status ?? "Unknown";
const argoHealth = (o: Obj) => o.status?.health?.status ?? "Unknown";
const helmStatusCls = (s: string) => (s === "deployed" ? "ok" : s === "failed" ? "bad" : s === "superseded" || s === "uninstalled" ? "muted" : "warn");

/** Quantities → millicores / bytes (same rules as the backend). */
function cpuMilli(q?: string): number {
  if (!q) return 0;
  const m = /^([\d.]+)([num]?)$/.exec(q);
  if (!m) return 0;
  return Number(m[1]) * ({ n: 1e-6, u: 1e-3, m: 1, "": 1000 } as Record<string, number>)[m[2]];
}
function memBytes(q?: string): number {
  if (!q) return 0;
  const m = /^([\d.]+)(Ki|Mi|Gi|Ti|k|M|G|T)?$/.exec(q);
  if (!m) return 0;
  const mult: Record<string, number> = { Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4, k: 1e3, M: 1e6, G: 1e9, T: 1e12 };
  return Number(m[1]) * (m[2] ? mult[m[2]] : 1);
}
const fmtMem = (b: number) => (b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(1)}Gi` : `${Math.round(b / 1024 ** 2)}Mi`);

type KindDef = { id: string; label: string; group: string; namespaced: boolean; cols: Col[]; source?: "helm" | "history" | "issues" | "checks" | "scaling" | "rbac"; crd?: boolean; externalSecretKind?: "ExternalSecret" | "ClusterExternalSecret" | "SecretStore" | "ClusterSecretStore" };
type CrdInfo = { id: string; group: string; version: string; kind: string; plural: string; namespaced: boolean;
  columns: { name: string; type: string; jsonPath: string }[] };

/** Table definition for a custom resource from its printer columns (what `kubectl get` shows). */
function crdKind(c: CrdInfo): KindDef {
  const cols: Col[] = [name];
  if (c.namespaced) cols.push(ns);
  for (const pc of c.columns) {
    if (pc.jsonPath === ".metadata.creationTimestamp") continue; // the age column is always added
    cols.push(pc.type === "date"
      ? { h: pc.name, v: (o) => age(jsonPath(o, pc.jsonPath)), sort: (o) => -ts(jsonPath(o, pc.jsonPath)) }
      : { h: pc.name, v: (o) => jsonPath(o, pc.jsonPath), cls: (o) => {
        const v = jsonPath(o, pc.jsonPath);
        return /status|ready|health|sync|phase|state/i.test(pc.name) && v ? statusClass(v === "True" ? "Ready" : v) : "";
      } });
  }
  cols.push(ageCol);
  return { id: c.id, label: c.kind, group: c.group, namespaced: c.namespaced, cols, crd: true };
}


/** Ready condition shared by the External Secrets Operator resources. */
function externalSecretReady(o: Obj, kind: string): Obj | undefined {
  const conditions: Obj[] = o.status?.conditions ?? [];
  if (kind === "ClusterExternalSecret") {
    return conditions.find((c) => c.type === "NotReady")
      ?? conditions.find((c) => c.type === "PartiallyReady")
      ?? conditions.find((c) => c.type === "Ready");
  }
  return conditions.find((c) => c.type === "Ready");
}

function externalSecretKindDef(c: CrdInfo): KindDef {
  const condition = (o: Obj) => externalSecretReady(o, c.kind);
  const state: Col = {
    h: t("Готовность"),
    v: (o) => condition(o)?.type === "PartiallyReady" ? t("Частично готово")
      : condition(o)?.type === "NotReady" ? t("Не готово")
      : condition(o)?.status === "True" ? t("Готов")
      : condition(o)?.status === "False" ? t("Ошибка") : t("Неизвестно"),
    cls: (o) => condition(o)?.type === "PartiallyReady" ? "warn"
      : condition(o)?.type === "NotReady" || condition(o)?.status === "False" ? "bad"
      : condition(o)?.status === "True" ? "ok" : "muted"
  };
  const cols: Col[] = [name];
  if (c.namespaced) cols.push(ns);
  cols.push(
    state,
    { h: t("Причина"), v: (o) => condition(o)?.reason ?? "", cls: () => "muted" },
    { h: t("Сообщение оператора"), v: (o) => condition(o)?.message ?? "", cls: () => "wrap" }
  );
  if (c.kind === "ExternalSecret") {
    cols.push(
      { h: t("Целевой Secret"), v: (o) => o.spec?.target?.name ?? o.metadata?.name ?? "" },
      { h: t("Хранилище"), v: (o) => o.spec?.secretStoreRef?.name ? `${o.spec.secretStoreRef.kind ?? "SecretStore"}/${o.spec.secretStoreRef.name}` : "" },
      { h: t("Последнее обновление"), v: (o) => o.status?.refreshTime ? age(o.status.refreshTime) : "", sort: (o) => -ts(o.status?.refreshTime) }
    );
  } else if (c.kind === "ClusterExternalSecret") {
    cols.push(
      { h: t("Имя ExternalSecret"), v: (o) => o.spec?.externalSecretName ?? "" },
      { h: t("Синхронизированные namespaces"), v: (o) => Array.isArray(o.status?.provisionedNamespaces) ? o.status.provisionedNamespaces.length : "" }
    );
  } else {
    cols.push({ h: t("Провайдер"), v: (o) => Object.keys(o.spec?.provider ?? {})[0] ?? "" });
  }
  cols.push(ageCol);
  return { id: c.id, label: c.kind, group: "External Secrets", namespaced: c.namespaced, cols, crd: true, externalSecretKind: c.kind as KindDef["externalSecretKind"] };
}

const eventCols: Col[] = [
  { h: "Когда", v: (o) => age(o.lastTimestamp ?? o.eventTime ?? o.metadata.creationTimestamp), sort: (o) => -ts(o.lastTimestamp ?? o.eventTime ?? o.metadata.creationTimestamp) },
  { h: "Тип", v: (o) => o.type ?? "", cls: (o) => (o.type === "Warning" ? "warn" : "muted") },
  ns,
  { h: "Объект", v: (o) => `${o.involvedObject?.kind ?? ""}/${o.involvedObject?.name ?? ""}` },
  { h: "Причина", v: (o) => o.reason ?? "" },
  { h: "Сообщение", v: (o) => o.message ?? "", cls: () => "wrap" },
  { h: "×", v: (o) => o.count ?? 1, sort: (o) => -(o.count ?? 1) }];

// diagnostics rows: { metadata: { namespace, name: <unique row id> }, d: Issue | Finding }
const SEV_LABEL: Record<string, string> = { critical: "критично", warning: "внимание", info: "совет" };
const sevCol: Col = { h: "Важность", v: (o) => SEV_LABEL[o.d.severity], sort: (o) => ({ critical: 0, warning: 1, info: 2 } as Record<string, number>)[o.d.severity],
  cls: (o) => (o.d.severity === "critical" ? "bad" : o.d.severity === "warning" ? "warn" : "muted") };
const objCol: Col = { h: "Объект", v: (o) => `${OBJ_KIND[o.d.kind] ?? o.d.kind}/${o.d.name}` };
const OBJ_KIND: Record<string, string> = { pods: "Pod", deployments: "Deployment", statefulsets: "StatefulSet", daemonsets: "DaemonSet", jobs: "Job", cronjobs: "CronJob",
  services: "Service", ingresses: "Ingress", persistentvolumeclaims: "PVC" };
const CAT_LABEL: Record<string, string> = { problem: "сбой", scheduling: "планирование", missing_ref: "нет объекта", network: "сеть",
  security: "безопасность", reliability: "надёжность", efficiency: "ресурсы" };
const diagNs: Col = { h: "Namespace", v: (o) => o.metadata.namespace ?? "" };
const issueCols: Col[] = [sevCol, diagNs, { h: "Приложение", v: (o) => o.d.app }, objCol,
  { h: "Что не так", v: (o) => o.d.title + (o.d.count > 1 ? ` ×${o.d.count}` : ""), cls: () => "wrap" },
  { h: "Тип", v: (o) => CAT_LABEL[o.d.category] ?? o.d.category, cls: () => "muted" }];
const checkCols: Col[] = [sevCol, { h: "Область", v: (o) => CAT_LABEL[o.d.category] ?? o.d.category }, diagNs, objCol,
  { h: "Проверка", v: (o) => o.d.title, cls: () => "wrap" }];

const KINDS: KindDef[] = [
  { id: "rbac", label: "Пользователи и права", group: "Доступ", namespaced: true, source: "rbac", cols: [
    name, { h: "Тип", v: o => o.subjectKind }, { h: "Область", v: o => o.scope },
    { h: "Роль", v: o => o.role }, { h: "Разрешения", v: o => o.rights, cls: () => "wrap" },
    { h: "Привязка", v: o => o.binding }] },
  { id: "roles", label: "Roles", group: "Доступ", namespaced: true, cols: [name, ns, ageCol] },
  { id: "clusterroles", label: "ClusterRoles", group: "Доступ", namespaced: false, cols: [name, ageCol] },
  { id: "rolebindings", label: "RoleBindings", group: "Доступ", namespaced: true, cols: [name, ns, { h: "Роль", v: o => `${o.roleRef?.kind || "Role"}/${o.roleRef?.name || "?"}` }, ageCol] },
  { id: "clusterrolebindings", label: "ClusterRoleBindings", group: "Доступ", namespaced: false, cols: [name, { h: "Роль", v: o => `${o.roleRef?.kind || "ClusterRole"}/${o.roleRef?.name || "?"}` }, ageCol] },
  { id: "issues", label: "Проблемы", group: "Диагностика", namespaced: true, source: "issues", cols: issueCols },
  { id: "checks", label: "Проверки", group: "Диагностика", namespaced: true, source: "checks", cols: checkCols },
  { id: "scaling", label: "Autoscaling", group: "Диагностика", namespaced: true, source: "scaling", cols: [
    { h: "Статус", v: o => o.limited ? t("Лимит достигнут") : o.message ? t("Внимание") : o.ready ? t("Готов") : "—",
      sort: o => o.rank, cls: o => o.message ? "bad" : o.limited ? "warn" : o.ready ? "ok" : "muted" },
    name, ns, { h: "Ресурсы / лимит", v: o => o.usage, cls: () => "wrap" },
    { h: "Причина", v: o => o.message, cls: () => "wrap" }, ageCol] },
  { id: "pods", label: "Pods", group: "Workloads", namespaced: true, cols: [
    name, ns,
    { h: "Ready", v: (o) => { const cs = o.status?.containerStatuses ?? []; return `${cs.filter((c: Obj) => c.ready).length}/${o.spec.containers.length}`; } },
    { h: "Статус", v: podStatus, cls: (o) => statusClass(podStatus(o)) },
    { h: "Рестарты", v: (o) => (o.status?.containerStatuses ?? []).reduce((a: number, c: Obj) => a + (c.restartCount ?? 0), 0),
      cls: (o) => ((o.status?.containerStatuses ?? []).some((c: Obj) => c.restartCount > 0) ? "warn" : "") },
    { h: "Нода", v: (o) => o.spec.nodeName ?? "" },
    { h: "IP", v: (o) => o.status?.podIP ?? "" },
    ageCol] },
  { id: "deployments", label: "Deployments", group: "Workloads", namespaced: true, cols: [
    name, ns,
    { h: "Ready", v: (o) => ready(o.status?.readyReplicas, o.spec.replicas), cls: (o) => readyCls(o.status?.readyReplicas, o.spec.replicas) },
    { h: "Up-to-date", v: (o) => o.status?.updatedReplicas ?? 0 },
    { h: "Available", v: (o) => o.status?.availableReplicas ?? 0 },
    ageCol] },
  { id: "statefulsets", label: "StatefulSets", group: "Workloads", namespaced: true, cols: [
    name, ns,
    { h: "Ready", v: (o) => ready(o.status?.readyReplicas, o.spec.replicas), cls: (o) => readyCls(o.status?.readyReplicas, o.spec.replicas) },
    ageCol] },
  { id: "daemonsets", label: "DaemonSets", group: "Workloads", namespaced: true, cols: [
    name, ns,
    { h: "Desired", v: (o) => o.status?.desiredNumberScheduled ?? 0 },
    { h: "Ready", v: (o) => o.status?.numberReady ?? 0, cls: (o) => readyCls(o.status?.numberReady, o.status?.desiredNumberScheduled) },
    ageCol] },
  { id: "replicasets", label: "ReplicaSets", group: "Workloads", namespaced: true, cols: [
    name, ns,
    { h: "Ready", v: (o) => ready(o.status?.readyReplicas, o.spec.replicas), cls: (o) => readyCls(o.status?.readyReplicas, o.spec.replicas) },
    ageCol] },
  { id: "jobs", label: "Jobs", group: "Workloads", namespaced: true, cols: [
    name, ns,
    { h: "Completions", v: (o) => `${o.status?.succeeded ?? 0}/${o.spec.completions ?? 1}` },
    { h: "Статус", v: (o) => (o.status?.failed ? "Failed" : o.status?.succeeded ? "Completed" : "Running"),
      cls: (o) => (o.status?.failed ? "bad" : o.status?.succeeded ? "muted" : "warn") },
    ageCol] },
  { id: "cronjobs", label: "CronJobs", group: "Workloads", namespaced: true, cols: [
    name, ns,
    { h: "Расписание", v: (o) => o.spec.schedule },
    { h: "Suspend", v: (o) => (o.spec.suspend ? "да" : ""), cls: (o) => (o.spec.suspend ? "warn" : "") },
    { h: "Последний запуск", v: (o) => age(o.status?.lastScheduleTime), sort: (o) => -ts(o.status?.lastScheduleTime) },
    ageCol] },
  { id: "services", label: "Services", group: "Сеть", namespaced: true, cols: [
    name, ns,
    { h: "Тип", v: (o) => o.spec.type },
    { h: "Cluster IP", v: (o) => o.spec.clusterIP ?? "" },
    { h: "External", v: (o) => (o.status?.loadBalancer?.ingress ?? []).map((i: Obj) => i.ip ?? i.hostname).join(", ") },
    { h: "Порты", v: (o) => (o.spec.ports ?? []).map((p: Obj) => `${p.port}${p.nodePort ? ":" + p.nodePort : ""}/${p.protocol}`).join(", ") },
    ageCol] },
  { id: "ingresses", label: "Ingresses", group: "Сеть", namespaced: true, cols: [
    name, ns,
    { h: "Class", v: (o) => o.spec.ingressClassName ?? "" },
    { h: "Хосты", v: (o) => (o.spec.rules ?? []).map((r: Obj) => r.host ?? "*").join(", ") },
    { h: "Адрес", v: (o) => (o.status?.loadBalancer?.ingress ?? []).map((i: Obj) => i.ip ?? i.hostname).join(", ") },
    ageCol] },
  { id: "configmaps", label: "ConfigMaps", group: "Конфигурация", namespaced: true, cols: [name, ns, { h: "Ключи", v: keys }, ageCol] },
  { id: "secrets", label: "Secrets", group: "Конфигурация", namespaced: true, cols: [name, ns, { h: "Тип", v: (o) => o.type }, { h: "Ключи", v: keys }, ageCol] },
  { id: "persistentvolumeclaims", label: "PVC", group: "Хранилище", namespaced: true, cols: [
    name, ns,
    { h: "Статус", v: (o) => o.status?.phase ?? "", cls: (o) => statusClass(o.status?.phase ?? "") },
    { h: "Размер", v: (o) => o.status?.capacity?.storage ?? o.spec.resources?.requests?.storage ?? "" },
    { h: "StorageClass", v: (o) => o.spec.storageClassName ?? "" },
    ageCol] },
  { id: "persistentvolumes", label: "PV", group: "Хранилище", namespaced: false, cols: [
    name,
    { h: "Статус", v: (o) => o.status?.phase ?? "", cls: (o) => statusClass(o.status?.phase ?? "") },
    { h: "Размер", v: (o) => o.spec.capacity?.storage ?? "" },
    { h: "Claim", v: (o) => (o.spec.claimRef ? `${o.spec.claimRef.namespace}/${o.spec.claimRef.name}` : "") },
    ageCol] },
  { id: "nodes", label: "Nodes", group: "Кластер", namespaced: false, cols: [
    name,
    { h: "Статус", v: nodeReady, cls: (o) => (nodeReady(o) === "Ready" ? "ok" : "bad") },
    { h: "Роли", v: (o) => Object.keys(o.metadata.labels ?? {}).filter((l) => l.startsWith("node-role.kubernetes.io/")).map((l) => l.split("/")[1]).join(",") },
    { h: "Версия", v: (o) => o.status?.nodeInfo?.kubeletVersion ?? "" },
    { h: "IP", v: (o) => (o.status?.addresses ?? []).find((a: Obj) => a.type === "InternalIP")?.address ?? "" },
    ageCol] },
  { id: "namespaces", label: "Namespaces", group: "Кластер", namespaced: false, cols: [
    name, { h: "Статус", v: (o) => o.status?.phase ?? "", cls: (o) => statusClass(o.status?.phase ?? "") }, ageCol] },
  { id: "events", label: "Events", group: "Кластер", namespaced: true, cols: eventCols },
  // recorded by OpsDeck (k8s_events.rs): events kept for a week instead of the cluster's hour (#55)
  { id: "event-history", label: "История событий", group: "Кластер", namespaced: true, source: "history", cols: eventCols },
  { id: "applications", label: "Applications", group: "Argo CD", namespaced: true, cols: [
    name, ns,
    { h: "Sync", v: argoSync, cls: (o) => (argoSync(o) === "Synced" ? "ok" : argoSync(o) === "OutOfSync" ? "warn" : "muted") },
    { h: "Health", v: argoHealth, cls: (o) => ({ Healthy: "ok", Progressing: "warn", Suspended: "muted", Missing: "bad", Degraded: "bad" } as Record<string, string>)[argoHealth(o)] ?? "muted" },
    { h: "Репозиторий", v: (o) => String(argoSrc(o).repoURL ?? "").replace(/^https?:\/\//, "").replace(/\.git$/, "") },
    { h: "Путь / чарт", v: (o) => argoSrc(o).path ?? argoSrc(o).chart ?? "" },
    { h: "Ревизия", v: (o) => argoSrc(o).targetRevision ?? "HEAD" },
    { h: "Назначение", v: (o) => `${o.spec?.destination?.namespace ?? ""}${o.spec?.destination?.name ? " @ " + o.spec.destination.name : ""}` },
    ageCol] },
  { id: "helm", label: "Releases", group: "Helm", namespaced: true, source: "helm", cols: [
    name, ns,
    { h: "Ревизия", v: (o) => o.revision, sort: (o) => o.revision },
    { h: "Статус", v: (o) => o.status ?? "", cls: (o) => helmStatusCls(o.status) },
    { h: "Chart", v: (o) => o.chart ?? "" },
    { h: "App version", v: (o) => o.app_version ?? "" },
    { h: "Обновлён", v: (o) => age(o.updated), sort: (o) => -ts(o.updated) }] },
];

// ---------- log view: buffer + text/pod filter over an xterm ----------

type LogLine = { pod?: string; text: string; time?: number; level?: Level };
const LOG_CAP = 50000;
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

class LogView {
  private lines: LogLine[] = [];
  private text = "";
  private pod = "";
  constructor(readonly term: Terminal) {}
  /** Окно времени: клик по столбику гистограммы оставляет только его строки (#73). */
  private range: [number, number] | null = null;
  private match = (l: LogLine) =>
    (!this.pod || l.pod === this.pod) && (!this.text || stripAnsi(l.text).toLowerCase().includes(this.text))
    && (!this.range || (l.time !== undefined && l.time >= this.range[0] && l.time <= this.range[1]));
  add(ls: LogLine[]) {
    this.lines.push(...ls);
    if (this.lines.length > LOG_CAP) this.lines.splice(0, this.lines.length - LOG_CAP);
    const shown = ls.filter(this.match);
    if (shown.length) this.term.write(shown.map((l) => l.text).join("\n") + "\n");
  }
  setFilter(text: string, pod = this.pod, range: [number, number] | null = this.range) {
    this.text = text.trim().toLowerCase();
    this.pod = pod;
    this.range = range;
    this.term.reset();
    const shown = this.lines.filter(this.match);
    // write in chunks so a big buffer doesn't freeze the UI
    for (let i = 0; i < shown.length; i += 5000) this.term.write(shown.slice(i, i + 5000).map((l) => l.text).join("\n") + "\n");
  }
  clear() {
    this.lines = [];
    this.range = null;
    this.term.reset();
  }
  /** Строки, попавшие в текущий фильтр — из них строится гистограмма. */
  shown(): LogLine[] {
    return this.lines.filter(this.match);
  }
  /** Все строки без фильтра по времени: гистограмма показывает весь буфер, даже когда выбрано окно. */
  timeline(): LogLine[] {
    const keep = this.range;
    this.range = null;
    const all = this.lines.filter(this.match);
    this.range = keep;
    return all;
  }
  get window(): [number, number] | null {
    return this.range;
  }
  /** Every visible line, without colors — for saving to a file. */
  all() {
    return this.lines.filter(this.match).map((l) => stripAnsi(l.text)).join("\n");
  }
  /** Selection, or the last `n` visible lines without colors. */
  tail(n = 150) {
    const sel = this.term.getSelection().trim();
    return sel || this.lines.filter(this.match).slice(-n).map((l) => stripAnsi(l.text)).join("\n");
  }
}

/** Kinds whose pods are worth listing in a tab. */
const POD_OWNERS = ["deployments", "statefulsets", "daemonsets", "replicasets", "jobs", "cronjobs"];

/** Does `pod` belong to `owner`, directly or through a ReplicaSet / Job? */
function ownerChain(pod: Obj, owner: Obj): boolean {
  const refs: Obj[] = pod?.metadata?.ownerReferences ?? [];
  const name: string = owner?.metadata?.name ?? "";
  const kind: string = owner?.kind ?? "";
  const uid: string | undefined = owner?.metadata?.uid;
  if (uid && refs.some((r) => r.uid === uid)) return true;
  // a Deployment owns pods through a ReplicaSet named <deployment>-<hash>, a CronJob through a Job
  const hash = pod?.metadata?.labels?.["pod-template-hash"];
  return refs.some((r) => {
    if (r.kind === "ReplicaSet") return hash ? r.name === `${name}-${hash}` : r.name.startsWith(`${name}-`);
    if (r.kind === "Job") return r.name === name || /-\d{8,}$/.test(r.name) && r.name.replace(/-\d{8,}$/, "") === name;
    return r.name === name && (!kind || r.kind.toLowerCase() + "s" === kind.toLowerCase() + "s");
  });
}

/** Sum of requests and limits over a pod's containers (init containers do not add up at runtime). */
function podAsk(o: Obj): { cpuReq: number; cpuLim: number; memReq: number; memLim: number } {
  const cs: Obj[] = o?.spec?.containers ?? [];
  const add = (where: "requests" | "limits", key: "cpu" | "memory") =>
    cs.reduce((n, c) => {
      const v = c.resources?.[where]?.[key];
      return n + (key === "cpu" ? cpuMilli(v) : memBytes(v));
    }, 0);
  return { cpuReq: add("requests", "cpu"), cpuLim: add("limits", "cpu"), memReq: add("requests", "memory"), memLim: add("limits", "memory") };
}

/** "120m / 500m" — what is used and what was requested; the limit goes into the tooltip. */
function askedHtml(used: number | undefined, req: number, lim: number, fmt: (n: number) => string): string {
  const u = used === undefined ? "" : fmt(used);
  if (!req && !lim) return esc(u);
  const share = (base: number) => (base ? ` (${Math.round(((used ?? 0) / base) * 100)}%)` : "");
  const title = [req ? `${t("запрос")} ${fmt(req)}${used !== undefined ? share(req) : ""}` : "", lim ? `${t("лимит")} ${fmt(lim)}${used !== undefined ? share(lim) : ""}` : ""]
    .filter(Boolean).join(", ");
  return `<span title="${esc(title)}">${esc(u || "—")}<span class="muted"> / ${esc(req ? fmt(req) : "—")}</span></span>`;
}

/** Red when over the limit, amber from 85% of it (or of the request when there is no limit). */
function askedCls(used: number | undefined, req: number, lim: number): string {
  if (used === undefined) return "";
  const base = lim || req;
  if (!base) return "";
  const p = used / base;
  return p >= 1 ? "bad" : p >= 0.85 ? "warn" : "";
}

const POD_COLORS = [36, 33, 35, 32, 34, 91, 96, 93];
function podColor(pod: string) {
  let h = 0;
  for (const ch of pod) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return POD_COLORS[h % POD_COLORS.length];
}

// ---------- persistence ----------

const store = {
  get(k: string) { try { return localStorage.getItem(`opsdeck.k8s.${k}`); } catch { return null; } },
  set(k: string, v: string) { try { localStorage.setItem(`opsdeck.k8s.${k}`, v); } catch { /* ignore */ } },
};

// ---------- view ----------

export function mountK8s(root: HTMLElement) {
  // the section can be turned off: its watch, log stream, timers and listeners stop with it
  const life = newLife();
  let unmounted = false;
  root.classList.add("k8s");
  root.innerHTML = `
    <aside class="k8s-side">
      <div class="side-head"><span>Кластеры</span><button class="icon" data-act="import" title="Импорт kubeconfig">${icon("plus", 16)}</button></div>
      <div class="ctx-list"></div>
      <div class="kind-list"></div>
    </aside>
    <div class="k8s-main">
      <div class="k8s-bar">
        <span class="ctx-title muted">выберите контекст</span>
        <span class="ro-badge" title="Изменения в этом контексте запрещены">${icon("lock", 14)} только чтение</span>
        <select class="ns-select" title="Namespace"></select>
        <input class="filter" placeholder="фильтр…" spellcheck="false" />
        <span class="label-box"><input class="lfilter" placeholder="метки: app=api, env in (prod)" spellcheck="false" title="Фильтр по меткам, как kubectl -l: app=api · tier!=db · env in (prod,stage) · env notin (dev) · canary (есть ключ) · !canary (нет ключа); условия через запятую" /><button type="button" class="icon label-pick" title="Выбрать метку из кластера">${icon("tag", 13)}</button></span>
        <span class="label-box" hidden><input class="nfilter" placeholder="метки ноды: pool=workers" spellcheck="false" title="Фильтр по меткам ноды для Pods и Nodes" /><button type="button" class="icon label-pick" title="Выбрать метку ноды из кластера">${icon("tag", 13)}</button></span>
        <span class="spacer"></span>
        <span class="count muted"></span>
        <button class="ghost prev-rows" hidden>←</button>
        <button class="ghost next-rows" hidden>→</button>
        <label class="muted auto" title="Живое обновление (watch): изменения в кластере появляются сразу"><input type="checkbox" class="auto-cb" checked /> live</label>
        <button class="ghost" data-act="create-yaml" title="Создать ресурсы из YAML в этом кластере">+ YAML</button>
        <button class="ghost" data-act="clean-pods" title="Принудительно удалить поды, зависшие в Terminating; завершённые и работающие не затрагиваются" hidden>${icon("trash", 14)} Очистить</button>
        <button class="icon" data-act="refresh" title="Обновить">${icon("refresh", 16)}</button>
        <button data-act="shell" title="Терминал с KUBECONFIG этого контекста (kubectl, helm, k9s)">${icon("k8s", 16)} Терминал</button>
        ${helpBtn("k8s")}
      </div>
      <div class="ns-tabs" title="Namespace, с которыми работаете: клик — переключиться, × — убрать"></div>
      <div class="k8s-err err" hidden></div>
      <div class="rbac-note muted" hidden>Показаны субъекты из RoleBinding и ClusterRoleBinding. Внешние пользователи и права вне RBAC здесь не перечисляются. Для добавления Role или RoleBinding используйте + YAML.</div>
      <div class="hist-bar" hidden>
        <span class="hist-state"></span>
        <button class="ghost" data-act="hist-toggle"></button>
        <label class="check muted"><input type="checkbox" class="hist-warn" checked /> только Warning</label>
        <span class="hist-top"></span>
        <span class="spacer"></span>
        <button class="ghost" data-act="hist-clear" title="Забыть записанные события этого кластера">Очистить</button>
      </div>
      <div class="pick-bar" hidden>
        <span class="pick-n"></span>
        <button class="ghost danger" data-act="pick-del">Удалить выбранные</button>
        <button class="ghost" data-act="pick-clear">Снять выделение</button>
      </div>
      <div class="diag-bar" hidden>
        <span class="diag-sum"></span>
        <label class="check muted" title="kube-system и другие служебные namespace"><input type="checkbox" class="diag-sys" /> системные namespace</label>
        <span class="spacer"></span>
        <span class="diag-note muted"></span>
      </div>
      <div class="table-wrap"><table class="res"><thead></thead><tbody></tbody></table></div>
      <div class="k8s-vsplit" role="separator" aria-orientation="horizontal" title="Потяните, чтобы изменить высоту панели деталей" hidden></div>
      <div class="drawer" hidden>
        <div class="drawer-head">
          <strong class="obj-title"></strong>
          <div class="drawer-tabs"></div>
          <span class="spacer"></span>
          <div class="drawer-actions"></div>
          <button class="icon" data-act="close-drawer" title="Закрыть">${icon("close", 16)}</button>
        </div>
        <div class="drawer-body"></div>
      </div>
    </div>
    <dialog class="k8s-create-dialog">
      <form method="dialog">
        <h3>Применить YAML к кластеру</h3>
        <p class="muted k8s-create-target"></p>
        <p class="muted">Вставьте один или несколько ресурсов, разделённых строкой ---.</p>
        <textarea class="k8s-create-editor" spellcheck="false" aria-label="YAML ресурсов" placeholder="apiVersion: v1&#10;kind: ConfigMap&#10;metadata:&#10;  name: example&#10;data:&#10;  key: value"></textarea>
        <p class="err k8s-create-error" role="alert"></p>
        <div class="actions"><button value="cancel">Закрыть</button><button class="primary" value="apply">Применить к кластеру</button></div>
      </form>
    </dialog>
    <dialog class="import-dialog">
      <form method="dialog">
        <h3>Добавить кластеры в OpsDeck</h3>
        <p class="muted">OpsDeck хранит свои копии kubeconfig в ~/.config/opsdeck/kubeconfigs (права 600) и не меняет ваш ~/.kube/config — обычный kubectl работает как раньше.</p>
        <div class="imp-section">
          <div class="side-head small">Из ~/.kube/config</div>
          <div class="sys-list"><p class="muted">загрузка…</p></div>
          <div class="actions"><button value="sys" class="primary" formnovalidate>Скопировать выбранные</button></div>
        </div>
        <details class="imp-section">
          <summary class="side-head small">Вставить YAML или перетащить файл в окно</summary>
          <label>Имя <input name="name" placeholder="prod-cluster" spellcheck="false" /></label>
          <label>YAML <textarea name="yaml" rows="10" spellcheck="false" placeholder="apiVersion: v1&#10;kind: Config&#10;clusters: …"></textarea></label>
          <div class="actions"><button value="ok" class="primary" formnovalidate>Импортировать YAML</button></div>
        </details>
        <p class="err form-err"></p>
        <div class="actions"><button value="cancel" formnovalidate>Закрыть</button></div>
      </form>
    </dialog>`;

  const $ = <T extends HTMLElement = HTMLElement>(s: string) => root.querySelector<T>(s)!;
  const ctxList = $(".ctx-list"), kindList = $(".kind-list"), nsSel = $<HTMLSelectElement>(".ns-select"), nsTabsEl = $(".ns-tabs");
  const lfilterIn = $<HTMLInputElement>(".lfilter");
  const nfilterIn = $<HTMLInputElement>(".nfilter");
  const lfilterBox = lfilterIn.closest<HTMLElement>(".label-box")!;
  const nfilterBox = nfilterIn.closest<HTMLElement>(".label-box")!;
  const lpickBtn = lfilterBox.querySelector<HTMLButtonElement>(".label-pick")!;
  const npickBtn = nfilterBox.querySelector<HTMLButtonElement>(".label-pick")!;
  const histBar = $(".hist-bar");
  const diagBar = $(".diag-bar"), diagSys = $<HTMLInputElement>(".diag-sys");
  const pickBar = $(".pick-bar");
  /** Rows ticked for a bulk action (#71), by keyOf; cleared when the kind, context or namespace changes. */
  const picked = new Set<string>();
  const filterIn = $<HTMLInputElement>(".filter"), errBox = $(".k8s-err"), thead = $("thead"), tbody = $("tbody");
  /** Когда таблицу последний раз удалось обновить: об этом пишем, если связь прервалась. */
  let lastOk = 0;
  const seenAt = () => (lastOk ? ` — ${t("данные на")} ${new Date(lastOk).toLocaleTimeString(locale())}` : "");
  function setStale(on: boolean) {
    if (!on) lastOk = Date.now();
    tbody.closest(".table-wrap")?.classList.toggle("stale", on);
  }
  const drawer = $(".drawer"), drawerBody = $(".drawer-body"), splitter = $(".k8s-vsplit"), countEl = $(".count"), autoCb = $<HTMLInputElement>(".auto-cb");
  let drawerWant = Number(store.get("drawerH"));
  if (!Number.isFinite(drawerWant) || drawerWant <= 0) drawerWant = 0;
  const applyDrawerHeight = () => {
    if (!drawerWant) { drawer.style.height = ""; return; }
    const avail = root.clientHeight;
    if (avail <= 0) return; // раздел скрыт: применим высоту, когда он появится
    drawer.style.height = `${clampDrawerHeight(drawerWant, avail)}px`;
  };
  applyDrawerHeight();
  splitter.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const y0 = e.clientY, h0 = drawer.offsetHeight;
    splitter.setPointerCapture(e.pointerId);
    splitter.classList.add("drag");
    const move = (ev: PointerEvent) => {
      drawerWant = h0 + y0 - ev.clientY;
      applyDrawerHeight();
    };
    const up = () => {
      splitter.removeEventListener("pointermove", move);
      splitter.removeEventListener("pointerup", up);
      splitter.removeEventListener("pointercancel", up);
      splitter.classList.remove("drag");
      drawerWant = drawer.offsetHeight;
      store.set("drawerH", String(drawerWant));
    };
    splitter.addEventListener("pointermove", move);
    splitter.addEventListener("pointerup", up);
    splitter.addEventListener("pointercancel", up);
  });
  splitter.addEventListener("dblclick", () => {
    drawerWant = 0;
    applyDrawerHeight();
    store.set("drawerH", "");
  });
  life.on(window, "resize", () => { if (drawerWant) applyDrawerHeight(); });
  const prevRows = $<HTMLButtonElement>(".prev-rows"), nextRows = $<HTMLButtonElement>(".next-rows");
  const PAGE_SIZE = 200;
  let rowOffset = 0;
  const resetRowLimit = () => { rowOffset = 0; };
  prevRows.onclick = () => { rowOffset = Math.max(0, rowOffset - PAGE_SIZE); render(); };
  nextRows.onclick = () => { rowOffset += PAGE_SIZE; render(); };

  let contexts: CtxInfo[] = [];
  let ctx: CtxInfo | null = null;
  let crdKinds: KindDef[] = [];
  let externalSecretKinds: KindDef[] = [];
  const allKinds = () => [...KINDS, ...externalSecretKinds, ...crdKinds];
  // Pods by default (the diagnostics are first in the list, but open only on purpose)
  const PODS = KINDS.find((k) => k.id === "pods")!;
  let kind = KINDS.find((k) => k.id === store.get("kind")) ?? PODS;
  let items: Obj[] = [];
  let nodeLabels = new Map<string, Record<string, string>>();
  // Versions of the inputs that are not part of the filter text: node labels and live metrics
  // change behind the same `items` array and must invalidate the filtered/sorted rows.
  let labelsSeq = 0;
  let metricsSeq = 0;
  const rowCache = new RowsCache<Obj>();
  async function loadNodeLabels(seq: number, force = false) {
    if (kind.id !== "pods" || !ctx || (!force && !nfilterIn.value.trim())) return;
    try {
      const nodes = await invoke<Obj[]>("k8s_list", { ctx: ref(), kind: "nodes", namespace: null });
      if (seq !== loadSeq || kind.id !== "pods") return;
      nodeLabels = new Map(nodes.map((n) => [n.metadata.name, n.metadata.labels ?? {}]));
      labelsSeq++;
      render();
    } catch {
      // Listing pods may be allowed even when listing nodes is forbidden.
    }
  }

  // ----- label picker: choose the labels that are actually in the list -----
  type LabelTarget = "objects" | "nodes";
  let labelPick: { input: HTMLInputElement; target: LabelTarget; anchor: HTMLButtonElement; query: string } | null = null;
  const labelPop = document.createElement("div");
  labelPop.className = "label-pop";
  labelPop.hidden = true;
  labelPop.innerHTML = `<div class="label-pop-head"><strong class="label-pop-title"></strong><span class="spacer"></span>
    <button type="button" class="ghost label-pop-clear">Сбросить фильтр</button>
    <button type="button" class="icon label-pop-x" title="Закрыть">${icon("close", 14)}</button></div>
    <input type="search" class="label-pop-q" placeholder="поиск метки…" spellcheck="false" />
    <div class="label-pop-list" data-no-i18n></div>`;
  document.body.appendChild(labelPop);
  const labelPopQ = labelPop.querySelector<HTMLInputElement>(".label-pop-q")!;
  const labelPopList = labelPop.querySelector<HTMLElement>(".label-pop-list")!;

  function labelGroups(target: LabelTarget): LabelGroup[] {
    if (target !== "nodes") return collectLabels(items);
    return collectLabels(kind.id === "nodes"
      ? items
      : [...nodeLabels.values()].map((labels) => ({ metadata: { labels } })));
  }

  function refreshLabelPick() {
    if (!labelPick) return;
    if (labelPick.target === "nodes" && nfilterBox.hidden) return closeLabelPick();
    const all = labelGroups(labelPick.target);
    const groups = findLabels(all, labelPick.query);
    const scroll = labelPopList.scrollTop;
    if (!groups.length) {
      labelPopList.innerHTML = `<p class="muted label-pop-empty">${esc(t(all.length ? "ничего не найдено" : "меток нет"))}</p>`;
      labelPopList.scrollTop = 0;
      return;
    }
    labelPopList.innerHTML = groups.map((g) => {
      const picked = pickedValues(labelPick!.input.value, g.key);
      return `<div class="label-group"><div class="label-key"><span class="label-key-name" title="${esc(g.key)}">${esc(g.key)}</span><span class="label-key-n">${g.count}</span></div><div class="label-vals">${
        g.values.map((v) => `<button type="button" class="label-val${picked.includes(v.value) ? " on" : ""}" data-key="${esc(g.key)}" data-val="${esc(v.value)}" title="${esc(`${g.key}=${v.value}`)}"><span>${v.value === "" ? esc(t("(пусто)")) : esc(v.value)}</span><span class="label-val-n">${v.count}</span></button>`).join("")
      }</div></div>`;
    }).join("");
    labelPopList.scrollTop = scroll;
  }

  function placeLabelPick() {
    if (!labelPick) return;
    const r = labelPick.anchor.getBoundingClientRect();
    const w = labelPop.offsetWidth, h = labelPop.offsetHeight;
    const left = Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8));
    const top = r.bottom + 6 + h > window.innerHeight - 8 ? Math.max(8, r.top - h - 6) : r.bottom + 6;
    labelPop.style.left = `${left}px`;
    labelPop.style.top = `${top}px`;
  }

  function openLabelPick(input: HTMLInputElement, target: LabelTarget, anchor: HTMLButtonElement) {
    if (labelPick?.input === input) return closeLabelPick();
    closeLabelPick();
    if (target === "nodes" && kind.id === "pods" && !nodeLabels.size) void loadNodeLabels(loadSeq, true);
    labelPick = { input, target, anchor, query: "" };
    labelPop.querySelector(".label-pop-title")!.textContent = t(target === "objects" ? "Метки объектов" : "Метки нод");
    labelPopQ.value = "";
    labelPop.hidden = false;
    refreshLabelPick();
    placeLabelPick();
    labelPopQ.focus();
  }

  function closeLabelPick() {
    if (!labelPick) return;
    labelPick = null;
    labelPop.hidden = true;
    labelPopQ.value = "";
  }

  lpickBtn.onclick = (e) => { e.stopPropagation(); openLabelPick(lfilterIn, "objects", lpickBtn); };
  npickBtn.onclick = (e) => { e.stopPropagation(); openLabelPick(nfilterIn, "nodes", npickBtn); };
  labelPopQ.oninput = () => {
    if (!labelPick) return;
    labelPick.query = labelPopQ.value;
    refreshLabelPick();
  };
  labelPop.querySelector(".label-pop-clear")!.addEventListener("click", () => {
    if (!labelPick) return;
    labelPick.input.value = "";
    labelPick.query = "";
    labelPopQ.value = "";
    resetRowLimit();
    render();
    labelPopQ.focus();
  });
  labelPop.querySelector(".label-pop-x")!.addEventListener("click", () => closeLabelPick());
  labelPopList.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-key]");
    if (!b || !labelPick) return;
    labelPick.input.value = toggleLabel(labelPick.input.value, b.dataset.key ?? "", b.dataset.val ?? "");
    resetRowLimit();
    render();
    labelPopQ.focus();
  });
  labelPop.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { e.stopPropagation(); closeLabelPick(); }
  });
  life.on(document, "pointerdown", (e) => {
    if (!labelPick) return;
    const t = e.target as Node;
    if (labelPop.contains(t) || labelPick.anchor.contains(t)) return;
    closeLabelPick();
  });
  life.on(window, "resize", closeLabelPick);

  let sortCol = 0, sortDir = 1;
  let selected: string | null = null; // "ns/name"
  let loadSeq = 0;
  let loading = 0;
  let drawerCleanup: (() => void) | null = null;

  const ref = (): Ctx => ({ file: ctx!.file, context: ctx!.context });
  const keyOf = (o: Obj) => `${o.metadata.namespace ?? ""}/${o.metadata.name}${kind.source === "rbac" ? `/${o.binding}/${o.subjectKind}` : ""}`;
  const currentNs = () => (kind.namespaced ? nsSel.value : "");

  // ----- contexts -----

  type Prefs = { hidden: string[]; readonly: string[] };
  let prefs: Prefs = { hidden: [], readonly: [] };
  const ctxKey = (c: { file: string; context: string }) => `${c.file}|${c.context}`;
  const isReadonly = () => !!ctx && prefs.readonly.includes(ctxKey(ctx));

  async function setPref(c: CtxInfo, list: "hidden" | "readonly", on: boolean) {
    const k = ctxKey(c);
    prefs[list] = prefs[list].filter((x) => x !== k);
    if (on) prefs[list].push(k);
    await invoke("k8s_prefs_set", { prefs }).catch((e) => toast(String(e), "err"));
    if (list === "readonly") toast(on ? `${c.context}: только чтение` : `${c.context}: изменения разрешены`);
    if (list === "hidden" && on) toast(`${c.context} скрыт — вернуть можно внизу списка`);
    loadContexts();
  }

  function ctxButton(c: CtxInfo) {
    const ro = prefs.readonly.includes(ctxKey(c));
    const b = document.createElement("div");
    b.className = "ctx-item";
    b.dataset.key = ctxKey(c);
    b.classList.toggle("active", !!ctx && ctxKey(ctx) === ctxKey(c));
    b.classList.toggle("ro", ro);
    b.title = `${c.server}\ncluster: ${c.cluster}\nuser: ${c.user}`;
    b.innerHTML = `<span class="ctx-name">${c.current ? "● " : ""}${esc(c.context)}${ro ? ` ${icon("lock", 14)}` : ""}</span>
      <span class="ctx-server muted">${esc(c.server.replace(/^https?:\/\//, ""))}</span>
      <span class="ctx-acts">
        <button class="icon" data-p="ro" title="${ro ? "Разрешить изменения" : "Только чтение: запретить apply/delete/scale/restart/exec"}">${ro ? icon("lockOpen", 14) : icon("lock", 14)}</button>
        <button class="icon" data-p="hide" title="Скрыть контекст из списка">${icon("eyeOff", 14)}</button>
        <button class="icon" data-p="del" title="Удалить контекст из kubeconfig (с резервной копией)">${icon("trash", 14)}</button>
      </span>`;
    b.onclick = (e) => {
      const p = (e.target as HTMLElement).closest<HTMLElement>("[data-p]")?.dataset.p;
      if (p === "ro") return setPref(c, "readonly", !ro);
      if (p === "hide") return setPref(c, "hidden", true);
      if (p === "del") return deleteContext(c);
      selectContext(c);
    };
    return b;
  }

  async function deleteContext(c: CtxInfo) {
    const v = await ask("Удалить контекст",
      `Удалить «${c.context}» из ${c.file}? Кластер и пользователь тоже удалятся, если их не использует другой контекст. ` +
      `Перед изменением сохранится копия файла. Для подтверждения введите имя контекста.`,
      { input: "", placeholder: c.context, ok: "Удалить", danger: true });
    if (v === null) return;
    if (v !== c.context) return toast("Имя не совпало — ничего не удалено", "err");
    try {
      const backup = await invoke<string>("k8s_delete_context", { ctx: { file: c.file, context: c.context } });
      toast(`Контекст удалён. Резервная копия: ${backup}`);
      if (ctx && ctxKey(ctx) === ctxKey(c)) { ctx = null; stopWatch(); store.set("ctx", ""); items = []; closeDrawer(); render(); }
      loadContexts();
    } catch (e) { toast(String(e), "err"); }
  }

  /** Read-only context: banner + disabled mutating/exec controls. */
  function syncReadonly() {
    const ro = isReadonly();
    root.classList.toggle("readonly", ro);
    $("[data-act=shell]").toggleAttribute("disabled", ro);
    $("[data-act=create-yaml]").toggleAttribute("disabled", ro || !ctx);
    $("[data-act=clean-pods]").toggleAttribute("disabled", ro);
    $("[data-act=shell]").title = ro ? "В режиме только чтения терминал с kubectl отключён" : "Терминал с KUBECONFIG этого контекста (kubectl, helm, k9s)";
  }

  async function loadContexts() {
    contexts = await invoke<CtxInfo[]>("k8s_contexts");
    const groups = new Map<string, CtxInfo[]>();
    prefs = await invoke<Prefs>("k8s_prefs_get").catch(() => ({ hidden: [], readonly: [] }));
    const visible = contexts.filter((c) => !prefs.hidden.includes(ctxKey(c)));
    const hidden = contexts.filter((c) => prefs.hidden.includes(ctxKey(c)));
    // OpsDeck's store keeps one file per context: show them as one group
    for (const c of visible) {
      const key = c.source === "opsdeck" ? "opsdeck" : c.file;
      groups.set(key, [...(groups.get(key) ?? []), c]);
    }
    ctxList.innerHTML = contexts.length ? "" : `<div class="pad empty-k8s"><p class="muted">В OpsDeck пока нет кластеров.</p>
      <button class="primary" data-act="import-empty">Добавить из ~/.kube/config</button></div>`;
    ctxList.querySelector<HTMLElement>("[data-act=import-empty]")?.addEventListener("click", () => openImport());
    for (const [file, list] of groups) {
      const g = document.createElement("div");
      g.className = "ctx-group";
      const own = file === "opsdeck";
      g.innerHTML = own
        ? `<div class="ctx-file" title="~/.config/opsdeck/kubeconfigs"><span>OpsDeck</span></div>`
        : list[0].source === "dir"
          ? `<div class="ctx-file" title="${esc(file)}"><span>${esc(list[0].label)}</span><span class="badge" title="${esc(t("Из папки в ⚙ → Kubernetes; файл читается на месте"))}">${esc(t("папка"))}</span></div>`
          : `<div class="ctx-file" title="${esc(file)}"><span>${esc(list[0].label)}</span><span class="badge warn" title="Общий kubeconfig: изменения затронут и обычный kubectl">общий</span></div>`;
      g.querySelector<HTMLElement>(".del")?.addEventListener("click", async () => {
        if ((await ask("Удалить kubeconfig", `Удалить импортированный файл «${list[0].label}»?`, { ok: "Удалить", danger: true })) === null) return;
        await invoke("k8s_remove_source", { file }).catch((e) => toast(String(e), "err"));
        if (ctx?.file === file) { ctx = null; stopWatch(); }
        loadContexts();
      });
      for (const c of list) g.appendChild(ctxButton(c));
      ctxList.appendChild(g);
    }
    if (hidden.length) {
      const g = document.createElement("details");
      g.className = "ctx-hidden";
      g.innerHTML = `<summary class="muted">Скрытые контексты (${hidden.length})</summary>`;
      for (const c of hidden) {
        const row = document.createElement("div");
        row.className = "ctx-hidden-row";
        row.innerHTML = `<span class="muted">${esc(c.context)}</span><button class="ghost" title="Вернуть в список">показать</button>`;
        row.querySelector("button")!.onclick = () => setPref(c, "hidden", false);
        g.appendChild(row);
      }
      ctxList.appendChild(g);
    }
    if (ctx && prefs.hidden.includes(ctxKey(ctx))) {
      // the selected context was just hidden: drop it
      ctx = null;
      stopWatch();
      store.set("ctx", "");
      $(".ctx-title").textContent = "выберите контекст";
      $(".ctx-title").classList.add("muted");
      items = [];
      closeDrawer();
      render();
    }
    syncReadonly();
    if (ctx && !contexts.some((c) => ctxKey(c) === ctxKey(ctx!))) {
      // the selected context is gone (deleted, or system configs switched off)
      ctx = null;
      stopWatch();
      $(".ctx-title").textContent = "выберите контекст";
      $(".ctx-title").classList.add("muted");
      items = [];
      closeDrawer();
      render();
    }
    if (!ctx) {
      const last = store.get("ctx");
      const pick = contexts.find((c) => `${c.file}|${c.context}` === last);
      if (pick) selectContext(pick);
    }
  }

  async function selectContext(c: CtxInfo) {
    resetRowLimit();
    stopWatch();
    const seq = ++loadSeq;
    ctx = c;
    store.set("ctx", `${c.file}|${c.context}`);
    ctxList.querySelectorAll<HTMLElement>(".ctx-item").forEach((b) => b.classList.toggle("active", b.dataset.key === ctxKey(c)));
    syncReadonly();
    $(".ctx-title").textContent = c.context;
    $(".ctx-title").classList.remove("muted");
    closeDrawer();
    items = [];
    root.classList.add("loading");
    render();
    const crds = discovery = loadCrds(c);
    await loadNamespaces(c);
    if (kind.crd || kind.source === "scaling") await crds;
    if (seq !== loadSeq || !ctx || ctxKey(ctx) !== ctxKey(c)) return;
    usage.clear();
    startWatch();
    loadMetrics();
  }

  async function loadNamespaces(c: CtxInfo) {
    const saved = store.get(`ns:${c.file}|${c.context}`);
    let names: string[] = [];
    try {
      names = (await invoke<Obj[]>("k8s_list", { ctx: { file: c.file, context: c.context }, kind: "namespaces", namespace: null })).map((n) => n.metadata.name).sort();
    } catch {
      // no RBAC for listing namespaces: offer the context default and manual entry
      names = [c.namespace];
    }
    if (!ctx || ctxKey(ctx) !== ctxKey(c)) return;
    nsSel.innerHTML = "";
    nsSel.add(new Option("Все namespaces", ""));
    for (const n of names) nsSel.add(new Option(n, n));
    if (saved && !names.includes(saved) && saved !== "") nsSel.add(new Option(saved, saved));
    nsSel.add(new Option("Другой…", "__other"));
    nsSel.value = saved ?? (names.length > 1 ? "" : c.namespace);
    loadNsTabs();
    pinNs(nsSel.value);
  }

  // ----- namespace: плашки тех, с которыми работают (#79) -----
  const MAX_NS_TABS = 8;
  let nsTabs: string[] = [];
  const nsTabsKey = () => `nstabs:${ctx!.file}|${ctx!.context}`;

  function loadNsTabs() {
    try { nsTabs = JSON.parse(store.get(nsTabsKey()) ?? "[]"); } catch { nsTabs = []; }
    if (!Array.isArray(nsTabs)) nsTabs = [];
    drawNsTabs();
  }
  function drawNsTabs() {
    nsTabsEl.innerHTML = nsTabs
      .map((n) => `<span class="ns-tab${n === nsSel.value ? " active" : ""}" data-ns="${esc(n)}">${esc(n)}<button class="x" data-ns-close="${esc(n)}" title="Убрать">×</button></span>`)
      .join("");
  }
  /** Выбранный namespace становится плашкой: между ними потом переключаются одним кликом. */
  function pinNs(n: string) {
    if (!n || !ctx) return;
    if (!nsTabs.includes(n)) {
      nsTabs.push(n);
      if (nsTabs.length > MAX_NS_TABS) nsTabs.shift();
      store.set(nsTabsKey(), JSON.stringify(nsTabs));
    }
    drawNsTabs();
  }

  function applyNs() {
    resetRowLimit();
    store.set(`ns:${ctx!.file}|${ctx!.context}`, nsSel.value);
    pinNs(nsSel.value);
    drawNsTabs();
    closeDrawer();
    startWatch();
    loadMetrics();
  }

  nsTabsEl.addEventListener("click", (e) => {
    const close = (e.target as HTMLElement).closest<HTMLElement>("[data-ns-close]")?.dataset.nsClose;
    if (close !== undefined) {
      nsTabs = nsTabs.filter((x) => x !== close);
      store.set(nsTabsKey(), JSON.stringify(nsTabs));
      drawNsTabs();
      return;
    }
    const n = (e.target as HTMLElement).closest<HTMLElement>("[data-ns]")?.dataset.ns;
    if (n === undefined || n === nsSel.value) return;
    if (![...nsSel.options].some((o) => o.value === n)) nsSel.add(new Option(n, n), nsSel.options.length - 1);
    nsSel.value = n;
    applyNs();
  });

  nsSel.onchange = async () => {
    if (nsSel.value === "__other") {
      const v = await ask("Namespace", "Имя namespace:", { input: "" });
      if (v) { if (![...nsSel.options].some((o) => o.value === v)) nsSel.add(new Option(v, v), nsSel.options.length - 1); nsSel.value = v; }
      else nsSel.value = "";
    }
    applyNs();
  };

  // ----- kinds -----

  let discovery = Promise.resolve();
  async function loadCrds(c: CtxInfo) {
    const list = await invoke<CrdInfo[]>("k8s_crds", { ctx: { file: c.file, context: c.context } }).catch(() => [] as CrdInfo[]);
    if (!ctx || ctxKey(ctx) !== ctxKey(c)) return;
    // Argo Applications already have a hand-made table. Give ESO resources a focused view.
    const esoKinds = new Set(["ExternalSecret", "ClusterExternalSecret", "SecretStore", "ClusterSecretStore"]);
    externalSecretKinds = list.filter((c) => c.group === "external-secrets.io" && esoKinds.has(c.kind)).map(externalSecretKindDef);
    crdKinds = list.filter((c) =>
      !(c.group === "argoproj.io" && c.kind === "Application") &&
      !(c.group === "external-secrets.io" && esoKinds.has(c.kind))
    ).map(crdKind);
    const saved = store.get("kind");
    const restored = saved?.startsWith("crd:") ? [...externalSecretKinds, ...crdKinds].find((k) => k.id === saved) : undefined;
    if (restored) kind = restored;
    else if (kind.crd && !allKinds().some((k) => k.id === kind.id)) kind = PODS; // CRD missing in this cluster
    renderKinds();
  }

  function selectKind(k: KindDef) {
    resetRowLimit();
    kind = k;
    const saved = storedKindId(k, KINDS);
    if (saved) store.set("kind", saved);
    sortCol = 0; sortDir = 1;
    closeDrawer();
    items = [];
    root.classList.add("loading");
    renderKinds();
    render();
    startWatch();
    loadMetrics();
  }

  function renderKinds() {
    const crdFilter = kindList.querySelector<HTMLInputElement>(".crd-filter")?.value ?? "";
    kindList.innerHTML = "";
    let group = "";
    for (const k of KINDS) {
      if (k.group !== group) {
        group = k.group;
        kindList.insertAdjacentHTML("beforeend", `<div class="side-head small">${esc(group)}</div>`);
      }
      const b = document.createElement("button");
      b.className = "kind-item";
      b.dataset.kind = k.id;
      b.classList.toggle("active", k === kind);
      b.textContent = k.label;
      b.onclick = () => selectKind(k);
      kindList.appendChild(b);
    }
    if (externalSecretKinds.length) {
      kindList.insertAdjacentHTML("beforeend", `<div class="side-head small">External Secrets <span class="muted">${externalSecretKinds.length}</span></div>`);
      for (const k of externalSecretKinds) {
        const b = document.createElement("button");
        b.className = "kind-item crd-item";
        b.classList.toggle("active", k.id === kind.id);
        b.textContent = k.label;
        b.title = `${k.label}.external-secrets.io`;
        b.onclick = () => selectKind(k);
        kindList.appendChild(b);
      }
    }
    if (crdKinds.length) {
      kindList.insertAdjacentHTML("beforeend", `<div class="side-head small">Custom resources <span class="muted">${crdKinds.length}</span></div>
        <input class="crd-filter" placeholder="фильтр CRD…" spellcheck="false" />`);
      const filter = kindList.querySelector<HTMLInputElement>(".crd-filter")!;
      filter.value = crdFilter;
      const q = crdFilter.trim().toLowerCase();
      const openGroups = new Set<string>(JSON.parse(store.get("crdOpen") ?? "[]") as string[]);
      const byGroup = new Map<string, KindDef[]>();
      for (const k of crdKinds) {
        if (q && !`${k.label} ${k.group}`.toLowerCase().includes(q)) continue;
        byGroup.set(k.group, [...(byGroup.get(k.group) ?? []), k]);
      }
      for (const [group, ks] of byGroup) {
        const d = document.createElement("details");
        d.className = "crd-group";
        d.open = !!q || openGroups.has(group) || ks.includes(kind);
        d.innerHTML = `<summary title="${esc(group)}">${esc(group)} <span class="muted">${ks.length}</span></summary>`;
        d.addEventListener("toggle", () => {
          d.open ? openGroups.add(group) : openGroups.delete(group);
          store.set("crdOpen", JSON.stringify([...openGroups]));
        });
        for (const k of ks) {
          const b = document.createElement("button");
          b.className = "kind-item crd-item";
          b.classList.toggle("active", k.id === kind.id);
          b.textContent = k.label;
          b.title = `${k.label}.${k.group}`;
          b.onclick = () => selectKind(k);
          d.appendChild(b);
        }
        kindList.appendChild(d);
      }
      let t = 0;
      filter.oninput = () => { clearTimeout(t); t = window.setTimeout(() => { renderKinds(); kindList.querySelector<HTMLInputElement>(".crd-filter")?.focus(); }, 150); };
    }
    nsSel.disabled = !kind.namespaced;
  }

  // ----- table -----

  // ----- live data: watch stream for API kinds, one-shot load for Helm -----

  let watchId = "";
  let unlistenWatch: (() => void) | null = null;
  let renderQueued = false;
  const queueRender = () => {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => { renderQueued = false; if (!root.hidden) render(); });
  };

  function stopWatch() {
    if (watchId) invoke("k8s_watch_stop", { id: watchId });
    unlistenWatch?.();
    unlistenWatch = null;
    watchId = "";
  }

  type WatchMsg = { type: "reset" | "apply" | "delete" | "error"; items?: Obj[]; uids?: string[]; message?: string; retrying?: boolean };

  async function startWatch() {
    stopWatch();
    if (!ctx) return;
    if (kind.source || !autoCb.checked) return refresh(true);
    const id = `w${++loadSeq}`;
    nodeLabels = new Map();
    labelsSeq++;
    if (kind.id === "pods") void loadNodeLabels(loadSeq);
    watchId = id;
    root.classList.add("loading");
    const un = await listen<WatchMsg>(k8sWatch(id), (e) => {
      if (watchId !== id) return;
      const m = e.payload;
      if (m.type === "error") {
        errBox.hidden = false;
        // пока связи нет, в таблице висит прежний снимок: без этого правку в кластере легко принять
        // за откат — на самом деле просто не обновилось (из отчёта)
        setStale(true);
        if (m.retrying) {
          errBox.classList.add("reconnecting");
          errBox.classList.remove("err");
          root.classList.add("loading");
          errBox.innerHTML = `<span>${esc(t("Связь с кластером прервалась, переподключаемся"))}${esc(seenAt())} <span class="muted">(${esc(m.message ?? "")})</span></span> <button class="ghost" data-act="watch-retry" style="margin-left:8px;padding:2px 8px;font-size:11.5px">Повторить</button>`;
          const btn = errBox.querySelector<HTMLButtonElement>("[data-act=watch-retry]");
          if (btn) btn.onclick = () => startWatch();
        } else {
          errBox.classList.remove("reconnecting");
          errBox.classList.add("err");
          errBox.textContent = `${m.message ?? t("ошибка watch")}${seenAt()}`;
          root.classList.remove("loading");
          render();
        }
        return;
      }
      errBox.hidden = true;
      errBox.classList.remove("reconnecting");
      errBox.classList.add("err");
      errBox.textContent = "";
      setStale(false);
      if (m.type === "reset") { items = m.items ?? []; root.classList.remove("loading"); }
      if (m.type === "apply") {
        const byUid = new Map(items.map((o) => [o.metadata.uid, o]));
        for (const o of m.items ?? []) byUid.set(o.metadata.uid, o);
        items = [...byUid.values()];
      }
      if (m.type === "delete") { const gone = new Set(m.uids); items = items.filter((o) => !gone.has(o.metadata.uid)); }
      queueRender();
    });
    if (watchId !== id) { un(); return; }
    unlistenWatch = un;
    invoke("k8s_watch_start", { ctx: ref(), id, kind: kind.id, namespace: currentNs() || null })
      .catch((err) => { errBox.hidden = false; errBox.textContent = String(err); root.classList.remove("loading"); render(); });
  }

  async function loadScaling(seq: number) {
    await discovery;
    if (seq !== loadSeq) return [];
    const sources = new Map([["Pod", "pods"], ["HorizontalPodAutoscaler", "horizontalpodautoscalers"], ["Event", "events"]]);
    for (const k of crdKinds) {
      if (/^crd:karpenter[.]sh[/]/.test(k.id) && ["NodePool", "NodeClaim"].includes(k.label)
        || /^crd:keda[.]sh[/]/.test(k.id) && k.label === "ScaledObject") sources.set(k.label, k.id);
    }
    const data: Record<string, Obj[]> = {};
    const errors: Obj[] = [];
    await Promise.all([...sources].map(async ([type, id]) => {
      try {
        data[type] = await invoke<Obj[]>("k8s_list", { ctx: ref(), kind: id,
          namespace: type === "NodePool" || type === "NodeClaim" ? null : currentNs() || null });
      } catch (e) {
        errors.push({ metadata: { name: type }, message: String(e), rank: -1, usage: "" });
      }
    }));
    return [...errors, ...scalingRows(data)];
  }

  async function loadRbac(): Promise<Obj[]> {
    const namespace = currentNs() || null;
    const list = <T>(kind: string, ns: string | null) => invoke<T[]>("k8s_list", { ctx: ref(), kind, namespace: ns });
    const results = await Promise.allSettled([
      list<Binding>("rolebindings", namespace), list<Binding>("clusterrolebindings", null),
      list<Role>("roles", namespace), list<Role>("clusterroles", null),
    ]);
    const missing = results.flatMap((r, i) => r.status === "rejected" ? [["RoleBindings", "ClusterRoleBindings", "Roles", "ClusterRoles"][i]] : []);
    const note = root.querySelector<HTMLElement>(".rbac-note")!;
    note.textContent = "Показаны субъекты из привязок RBAC. Внешние пользователи и права вне RBAC здесь не перечисляются. Для добавления Role или RoleBinding используйте + YAML."
      + (missing.length ? ` Нет доступа к чтению: ${missing.join(", ")}. Сводка неполная.` : "");
    if (results[0].status === "rejected" && results[1].status === "rejected") throw new Error("Нет доступа к чтению привязок RBAC");
    const value = <T>(index: number): T[] => results[index].status === "fulfilled" ? results[index].value as T[] : [];
    return accessRows(value<Binding>(0), value<Binding>(1), value<Role>(2), value<Role>(3));
  }

  async function refresh(restart = false) {
    if (!ctx || (loading && !restart)) return;
    const seq = ++loadSeq;
    loading = seq;
    nodeLabels = new Map();
    labelsSeq++;
    if (kind.id === "pods") void loadNodeLabels(seq);
    root.classList.add("loading");
    try {
      const list = kind.source === "rbac" ? await loadRbac()
        : kind.source === "scaling" ? await loadScaling(seq)
        : kind.source === "helm"
        ? await invoke<Obj[]>("k8s_helm_releases", { ctx: ref(), namespace: currentNs() || null })
        : kind.source === "history" ? await loadHistory()
        : kind.source === "issues" || kind.source === "checks" ? await loadDiag(kind.source)
        : await invoke<Obj[]>("k8s_list", { ctx: ref(), kind: kind.id, namespace: currentNs() || null });
      if (seq !== loadSeq) return;
      items = list;
      errBox.hidden = true;
      setStale(false);
      render();
    } catch (e) {
      if (seq !== loadSeq) return;
      errBox.hidden = false;
      // список не обновился — на экране прежний снимок, и это должно быть видно
      errBox.textContent = `${e}${seenAt()}`;
      setStale(true);
      render();
    } finally {
      if (loading === seq) loading = 0;
      if (seq === loadSeq) root.classList.remove("loading");
    }
  }

  // ----- diagnostics: problems and checks, computed from what the kubeconfig can read -----
  diagSys.checked = store.get("diag-sys") === "1";
  diagSys.onchange = () => { store.set("diag-sys", diagSys.checked ? "1" : "0"); refresh(); };
  async function loadDiag(what: "issues" | "checks"): Promise<Obj[]> {
    const namespace = currentNs() || null;
    const denied: string[] = [];
    const list = (k: string, label: string) => invoke<Obj[]>("k8s_list", { ctx: ref(), kind: k, namespace }).catch(() => { denied.push(label); return [] as Obj[]; });
    const names = (k: string, label: string) => invoke<{ namespace: string; name: string }[]>("k8s_names", { ctx: ref(), kind: k, namespace }).catch(() => { denied.push(label); return null; });
    const [pods, deployments, statefulsets, daemonsets, jobs, cronjobs, services, endpointslices, ingresses, pvcs, pdbs, configmaps, secrets] = await Promise.all([
      list("pods", "Pods"), list("deployments", "Deployments"), list("statefulsets", "StatefulSets"), list("daemonsets", "DaemonSets"),
      list("jobs", "Jobs"), list("cronjobs", "CronJobs"), list("services", "Services"),
      list("crd:discovery.k8s.io/v1/endpointslices/EndpointSlice/true", "EndpointSlices"), list("ingresses", "Ingresses"),
      list("persistentvolumeclaims", "PVC"), list("crd:policy/v1/poddisruptionbudgets/PodDisruptionBudget/true", "PodDisruptionBudgets"),
      names("configmaps", "ConfigMaps"), names("secrets", "Secrets"),
    ]);
    if (!pods.length && denied.length >= 12) throw new Error(t("Нет доступа к объектам кластера — диагностика невозможна"));
    const snap: Snapshot = { pods, deployments, statefulsets, daemonsets, jobs, cronjobs, services, endpointslices, ingresses, pvcs, pdbs,
      // without the right to list ConfigMaps/Secrets every reference would look missing: skip that check
      configmaps: configmaps ?? [], secrets: secrets ?? [], now: Date.now() };
    let rows: (Issue | Finding)[] = what === "issues" ? findProblems(snap) : runChecks(snap);
    if (what === "issues" && (!configmaps || !secrets)) rows = rows.filter((r) => r.category !== "missing_ref");
    if (!diagSys.checked) rows = rows.filter((r) => !isSystemNs(r.namespace));
    const n = (sev: string) => rows.filter((r) => r.severity === sev).length;
    diagBar.querySelector(".diag-sum")!.innerHTML = rows.length
      ? [["critical", "bad"], ["warning", "warn"], ["info", "muted"]].filter(([s]) => n(s)).map(([s, c]) => `<span class="${c}">● ${n(s)} ${esc(t(SEV_LABEL[s]))}</span>`).join(" ")
      : `<span class="ok">✓ ${esc(t(what === "issues" ? "Проблем не найдено" : "Замечаний нет"))}</span>`;
    diagBar.querySelector(".diag-note")!.textContent = denied.length ? `${t("Нет прав на чтение")}: ${denied.join(", ")} — ${t("эти проверки пропущены")}` : "";
    return rows.map((d, i) => ({ metadata: { namespace: d.namespace, name: `${d.kind}/${d.name}#${i}` }, d }));
  }

  // ----- event history (#55) -----
  const histWarn = $<HTMLInputElement>(".hist-warn");
  let histOn = false;
  async function loadHistory(): Promise<Obj[]> {
    const h = await invoke<{ enabled: boolean; rows: Obj[] }>("k8s_history", { ctx: ref(), warnings: histWarn.checked });
    histOn = h.enabled;
    const rows = currentNs() ? h.rows.filter((r) => r.metadata.namespace === currentNs()) : h.rows;
    drawHistBar(rows);
    return rows;
  }
  /** Recording state, and what fell over most in the last 24 h. */
  function drawHistBar(rows: Obj[]) {
    histBar.querySelector(".hist-state")!.innerHTML = histOn
      ? `<span class="ok">● ${esc(t("Запись идёт"))}</span> <span class="muted">${esc(t("— пока OpsDeck открыт, события хранятся неделю"))}</span>`
      : `<span class="muted">${esc(t("Запись выключена: Kubernetes хранит события около часа"))}</span>`;
    histBar.querySelector<HTMLElement>("[data-act=hist-toggle]")!.textContent = histOn ? t("Остановить запись") : t("Записывать события этого кластера");
    histBar.querySelector<HTMLElement>("[data-act=hist-toggle]")!.className = histOn ? "ghost" : "primary";
    const day = Date.now() - 24 * 3600 * 1000;
    const by = new Map<string, number>();
    for (const r of rows) if (new Date(r.lastTimestamp).getTime() >= day) by.set(r.reason ?? "", (by.get(r.reason ?? "") ?? 0) + (r.count ?? 1));
    const top = [...by.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
    histBar.querySelector(".hist-top")!.innerHTML = top.length
      ? `<span class="muted">${esc(t("за 24 ч"))}:</span> ` + top.map(([r, n]) => `<button class="chip" data-reason="${esc(r)}" title="${esc(t("Показать только"))} ${esc(r)}">${esc(r)} ×${n}</button>`).join(" ")
      : "";
  }
  histBar.addEventListener("click", async (e) => {
    const el = e.target as HTMLElement;
    const reason = el.closest<HTMLElement>("[data-reason]")?.dataset.reason;
    if (reason !== undefined) { filterIn.value = reason; render(); return; }
    const act = el.closest<HTMLElement>("[data-act]")?.dataset.act;
    if (!ctx) return;
    if (act === "hist-toggle") {
      await invoke("k8s_history_set", { ctx: ref(), on: !histOn }).catch((err) => toast(String(err), "err"));
      if (!histOn) toast(t("Запись событий включена — новые события появятся здесь"));
      refresh();
    }
    if (act === "hist-clear" && (await ask(t("Очистить историю"), t("Забыть записанные события этого кластера? Запись (если включена) продолжится."), { ok: t("Очистить"), danger: true })) !== null) {
      await invoke("k8s_history_clear", { ctx: ref() }).catch((err) => toast(String(err), "err"));
      refresh();
    }
  });
  histWarn.onchange = () => refresh();

  // ----- metrics-server -----

  type Usage = { namespace: string; name: string; cpu_m: number; mem: number };
  let usage = new Map<string, Usage>();
  let metricsFor = "";
  let metricsOk = false;
  const TREND = 30;
  const trend = new Map<string, { cpu: number[]; mem: number[] }>();
  let histFor = "";
  async function loadMetrics() {
    if (!ctx || root.hidden || !["pods", "nodes"].includes(kind.id)) return;
    const key = `${ctxKey(ctx)}|${kind.id}|${currentNs()}`;
    const wasOk = metricsOk;
    try {
      const list = await invoke<Usage[]>("k8s_metrics", { ctx: ref(), kind: kind.id, namespace: currentNs() || null });
      if (key !== `${ctx && ctxKey(ctx)}|${kind.id}|${currentNs()}`) return;
      usage = new Map(list.map((u) => [`${u.namespace}/${u.name}`, u]));
      if (kind.id === "nodes") {
        // a short history per node for the sparklines (cleared when the context changes)
        if (histFor !== key) { trend.clear(); histFor = key; }
        for (const u of list) {
          const h = trend.get(u.name) ?? { cpu: [], mem: [] };
          h.cpu.push(u.cpu_m); h.mem.push(u.mem);
          if (h.cpu.length > TREND) { h.cpu.shift(); h.mem.shift(); }
          trend.set(u.name, h);
        }
      }
      metricsFor = key;
      metricsOk = true;
    } catch {
      metricsOk = false; // no metrics-server or no RBAC: just no columns
    }
    // only live numbers (or losing the columns) change the rows; a failed poll changes nothing
    if (metricsOk || wasOk) metricsSeq++;
    queueRender();
  }
  const metricCols = (): Col[] => {
    if (!metricsOk || !ctx || metricsFor !== `${ctxKey(ctx)}|${kind.id}|${currentNs()}`) return [];
    const u = (o: Obj) => usage.get(`${o.metadata.namespace ?? ""}/${o.metadata.name}`);
    if (kind.id === "pods") return [
      // usage next to what the pod asked for: a number alone says nothing about whether it fits (#79)
      { h: "CPU", v: (o) => (u(o) ? `${Math.round(u(o)!.cpu_m)}m` : ""), sort: (o) => u(o)?.cpu_m ?? -1, first: "desc",
        html: (o) => askedHtml(u(o)?.cpu_m, podAsk(o).cpuReq, podAsk(o).cpuLim, (x) => `${Math.round(x)}m`),
        cls: (o) => askedCls(u(o)?.cpu_m, podAsk(o).cpuReq, podAsk(o).cpuLim) },
      { h: "RAM", v: (o) => (u(o) ? fmtMem(u(o)!.mem) : ""), sort: (o) => u(o)?.mem ?? -1, first: "desc",
        html: (o) => askedHtml(u(o)?.mem, podAsk(o).memReq, podAsk(o).memLim, fmtMem),
        cls: (o) => askedCls(u(o)?.mem, podAsk(o).memReq, podAsk(o).memLim) },
    ];
    const pct = (used: number, total: number) => (total ? ` · ${Math.round((used / total) * 100)}%` : "");
    // Сортировка узлов — по доле занятого, а не по гигабайтам: колонка и красится по доле, и
    // «больше всего занято» для узла значит «ближе к пределу», а не «больше байт» (из отчёта).
    const share = (used: number | undefined, total: number) => (used === undefined ? -1 : total ? used / total : 0);
    const hot = (used: number, total: number) => (total && used / total > 0.85 ? "bad" : total && used / total > 0.7 ? "warn" : "");
    // live view of a node: a bar of the share used and a sparkline of the last samples
    const live = (o: Obj, text: string, used: number, total: number, series: number[]) => {
      const p = total ? Math.min(100, (used / total) * 100) : 0;
      const pts = series.length > 1 && total
        ? series.map((x, i) => `${((i / (TREND - 1)) * 60).toFixed(1)},${(16 - Math.min(1, x / total) * 15).toFixed(1)}`).join(" ")
        : "";
      return `<span class="k8s-live"><span class="k8s-bar-u"><i style="width:${p.toFixed(0)}%"></i></span>`
        + `${pts ? `<svg class="k8s-spark" viewBox="0 0 60 17" preserveAspectRatio="none"><polyline points="${pts}" /></svg>` : ""}`
        + `<span>${esc(text)}</span></span>`;
    };
    const cpuT = (o: Obj) => cpuMilli(o.status?.allocatable?.cpu), memT = (o: Obj) => memBytes(o.status?.allocatable?.memory);
    const cpuText = (o: Obj) => (u(o) ? `${Math.round(u(o)!.cpu_m)}m${pct(u(o)!.cpu_m, cpuT(o))}` : "");
    const memText = (o: Obj) => (u(o) ? `${fmtMem(u(o)!.mem)}${pct(u(o)!.mem, memT(o))}` : "");
    return [
      { h: "CPU", v: cpuText, sort: (o) => share(u(o)?.cpu_m, cpuT(o)), first: "desc", cls: (o) => (u(o) ? hot(u(o)!.cpu_m, cpuT(o)) : ""),
        html: (o) => (u(o) ? live(o, cpuText(o), u(o)!.cpu_m, cpuT(o), trend.get(o.metadata.name)?.cpu ?? []) : "") },
      { h: "RAM", v: memText, sort: (o) => share(u(o)?.mem, memT(o)), first: "desc", cls: (o) => (u(o) ? hot(u(o)!.mem, memT(o)) : ""),
        html: (o) => (u(o) ? live(o, memText(o), u(o)!.mem, memT(o), trend.get(o.metadata.name)?.mem ?? []) : "") },
    ];
  };

  function skeletonRows(cols: Col[]): string {
    const w = [
      [65, 45, 30, 45, 25, 55, 45, 35],
      [50, 35, 30, 40, 20, 60, 40, 30],
      [75, 50, 30, 45, 25, 45, 45, 35],
      [55, 40, 30, 35, 20, 50, 40, 30],
      [70, 35, 30, 40, 25, 55, 45, 35],
      [60, 45, 30, 35, 20, 40, 40, 30],
    ];
    return w.map((row) =>
      `<tr class="skeleton-row">${cols.map((_, i) =>
        `<td><span class="skeleton-cell" style="width:${row[i % row.length]}%"></span></td>`
      ).join("")}</tr>`
    ).join("");
  }

  /** Колонки таблицы: свои у вида плюс метрики перед «Возрастом». */
  function columns(): Col[] {
    const base = kind.namespaced && currentNs() ? kind.cols.filter((c) => c !== ns) : kind.cols;
    const mc = metricCols();
    return mc.length ? [...base.slice(0, -1), ...mc, base[base.length - 1]] : base;
  }

  function render() {
    root.querySelector<HTMLElement>(".rbac-note")!.hidden = kind.source !== "rbac";
    nfilterBox.hidden = kind.id !== "pods" && kind.id !== "nodes";
    histBar.hidden = kind.source !== "history";
    diagBar.hidden = kind.source !== "issues" && kind.source !== "checks";
    const cleanPodsBtn = $("[data-act=clean-pods]");
    cleanPodsBtn.hidden = kind.id !== "pods" || !ctx;
    cleanPodsBtn.toggleAttribute("disabled", isReadonly());
    const cols = columns();
    if (sortCol >= cols.length) sortCol = 0;
    // deleting, logs and shell make sense for real objects only, not for diagnostics, Helm or recorded events
    const pickable = !kind.source && !isReadonly();
    const thPick = pickable ? `<th class="pick"><input type="checkbox" class="pick-all" title="${esc(t("Выбрать показанные"))}" /></th>` : "";
    thead.innerHTML = `<tr>${thPick}${cols.map((c, i) => `<th data-i="${i}" class="${i === sortCol ? (sortDir > 0 ? "asc" : "desc") : ""}">${esc(c.h)}</th>`).join("")}${pickable ? `<th class="row-acts-h"></th>` : ""}</tr>`;
    if (items.length === 0 && root.classList.contains("loading")) {
      tbody.innerHTML = skeletonRows(cols);
      countEl.textContent = "";
      prevRows.hidden = nextRows.hidden = true;
      openPending();
      syncDetails();
      return;
    }
    const q = filterIn.value.trim().toLowerCase();
    let sel: Term[] = [];
    let nodeSel: Term[] = [];
    try {
      sel = parseSelector(lfilterIn.value);
      lfilterIn.classList.remove("bad");
      lfilterIn.removeAttribute("aria-invalid");
    } catch (e) {
      lfilterIn.classList.add("bad");
      lfilterIn.setAttribute("aria-invalid", "true");
      lfilterIn.dataset.err = (e as Error).message;
    }
    try {
      nodeSel = parseSelector(nfilterIn.value);
      nfilterIn.classList.remove("bad");
      nfilterIn.removeAttribute("aria-invalid");
    } catch (e) {
      nfilterIn.classList.add("bad");
      nfilterIn.setAttribute("aria-invalid", "true");
      nfilterIn.dataset.err = (e as Error).message;
    }
    // всё, от чего зависят строки: сами объекты (ссылка на массив), фильтры, сортировка,
    // метки нод и живые метрики. Пока ничего не изменилось, фильтровать и сортировать незачем.
    const rowsKey = [
      labelsSeq, metricsSeq, kind.id, kind.source ?? "", ctx ? ctxKey(ctx) : "", currentNs(),
      filterIn.value, lfilterIn.value, nfilterIn.value, sortCol, sortDir,
      cols.map((c) => c.h).join("|"),
    ].join("\u0000");
    const rows = rowCache.get(items, rowsKey, () => {
      const out = items.filter((o) => !sel.length || matches(sel, o.metadata?.labels))
        .filter((o) => !nodeSel.length || kind.id !== "pods" && kind.id !== "nodes"
          || kind.id === "nodes" && matches(nodeSel, o.metadata?.labels)
          || kind.id === "pods" && !!nodeLabels.get(o.spec?.nodeName) && matches(nodeSel, nodeLabels.get(o.spec.nodeName)))
        .filter((o) => !q || cols.some((c) => String(c.v(o)).toLowerCase().includes(q)));
      const sc = cols[sortCol];
      const sv = (o: Obj) => (sc.sort ?? sc.v)(o);
      out.sort((a, b) => {
        const x = sv(a), y = sv(b);
        return (typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true })) * sortDir;
      });
      return out;
    });
    if (rowOffset >= rows.length) rowOffset = Math.max(0, Math.ceil(rows.length / PAGE_SIZE) - 1) * PAGE_SIZE;
    const visibleRows = rows.slice(rowOffset, rowOffset + PAGE_SIZE).map((o) => ({ o, cells: cols.map((c) => String(c.v(o))) }));
    tbody.innerHTML = visibleRows.map(({ o, cells }) => {
      const k = keyOf(o);
      const tick = pickable ? `<td class="pick"><input type="checkbox" class="pick-one" ${picked.has(k) ? "checked" : ""} /></td>` : "";
      return `<tr data-key="${esc(k)}" class="${k === selected ? "sel" : ""} ${picked.has(k) ? "picked" : ""}">${tick}${
        cells.map((v, i) => `<td class="${cols[i].cls?.(o) ?? ""}">${cols[i].html ? cols[i].html!(o) : esc(v)}</td>`).join("")}${pickable ? `<td class="row-acts">${rowActs(o)}</td>` : ""}</tr>`;
    }).join("");
    // ticks only apply to what is on screen: a filtered-out row keeps its tick but is not shown
    if (cursor) tbody.querySelector(`tr[data-key="${CSS.escape(cursor)}"]`)?.classList.add("cur");
    const all = tbody.closest("table")!.querySelector<HTMLInputElement>(".pick-all");
    if (all) all.checked = visibleRows.length > 0 && visibleRows.every((r) => picked.has(keyOf(r.o)));
    if (picked.size) {
      const existing = new Set(items.map(keyOf));
      for (const k of picked) if (!existing.has(k)) picked.delete(k);
    }
    syncPickBar();
    countEl.textContent = ctx ? `${rows.length > PAGE_SIZE ? `${rowOffset + 1}–${rowOffset + visibleRows.length} из ` : ""}${rows.length}${rows.length !== items.length ? ` (всего ${items.length})` : ""}` : "";
    if (kind.source === "scaling" && ctx) countEl.textContent += " · Pending: " + rows.filter(o => o.metadata.name.startsWith("Pod/")).length;
    prevRows.hidden = rowOffset === 0;
    nextRows.hidden = rowOffset + PAGE_SIZE >= rows.length;
    openPending();
    syncDetails();
    refreshLabelPick();
  }

  /** Clicks a tab of the open drawer by its label. */
  function openDrawerTab(label: string) {
    const b = [...drawer.querySelectorAll<HTMLElement>(".drawer-tabs .dtab")].find((x) => x.textContent === t(label));
    b?.click();
  }

  /** Icons in a row: copy the name, logs, shell, delete (#74). */
  function rowActs(o: Obj): string {
    const b = (act: string, title: string, ic: string) => `<button class="icon" data-ra="${act}" title="${esc(t(title))}">${ic}</button>`;
    const parts = [b("copy", "Скопировать имя", icon("copy", 14))];
    if (kind.id === "pods") parts.push(b("logs", "Логи", icon("notes", 14)), b("shell", "Shell", icon("terminal", 14)));
    else if (["deployments", "statefulsets", "daemonsets", "replicasets", "jobs"].includes(kind.id)) parts.push(b("logs", "Логи", icon("notes", 14)));
    else if (kind.id === "nodes") parts.push(b("shell", "Shell", icon("terminal", 14)));
    parts.push(b("del", "Удалить", icon("trash", 14)));
    return parts.join("");
  }

  function syncPickBar() {
    pickBar.hidden = picked.size === 0;
    pickBar.querySelector(".pick-n")!.textContent = `${t("Выбрано")}: ${picked.size}`;
  }

  /** Still inside its grace window: the pod may be shutting down normally, so forcing it is unsafe. */
  const STUCK_BUFFER_SECS = 60;
  const terminatingFor = (o: Obj): { secs: number; grace: number } | null => {
    const since = Date.parse(o.metadata.deletionTimestamp ?? "");
    if (Number.isNaN(since)) return null;
    const grace = Number(o.metadata.deletionGracePeriodSeconds);
    return { secs: Math.max(0, Math.round((Date.now() - since) / 1000)), grace: Number.isFinite(grace) && grace >= 0 ? grace : 30 };
  };

  /** Only a pod stuck in Terminating is a cleanup target: finished, failed, live and normally shutting-down pods are untouched. */
  const cleanTarget = (o: Obj) => {
    const term = terminatingFor(o);
    return !!term && term.secs >= term.grace + STUCK_BUFFER_SECS;
  };

  /** Force-removes pods stuck in Terminating; a typed count guards the bulk delete. */
  async function cleanupPods() {
    if (!ctx || kind.id !== "pods" || isReadonly()) return;
    const targets = items.filter(cleanTarget);
    if (!targets.length) return toast(t("Зависших в Terminating подов нет"));
    const scope = currentNs() ? `${t("в namespace")} ${currentNs()}` : t("во всех namespace");
    const v = await ask(t("Очистка подов"),
      `${scope} ${t("в контексте")} ${ctx.context}: ${t("зависших в Terminating")} ${targets.length}. ` +
      t("Удалятся только зависшие поды — принудительно, как kubectl delete --grace-period=0 --force. Завершённые, работающие и ожидающие не затрагиваются.") +
      ` ${t("Для подтверждения введите количество.")}`,
      { input: "", placeholder: String(targets.length), ok: t("Очистить"), danger: true });
    if (v === null) return;
    if (v.trim() !== String(targets.length)) return toast(t("Число не совпало — ничего не удалено"), "err");
    try {
      const r = await invoke<{ deleted: number; failed: string[] }>("k8s_cleanup_pods", { ctx: ref(), namespace: currentNs() || null });
      if (r.failed.length) toast(`${t("Очищено")}: ${r.deleted}, ${t("с ошибкой")}: ${r.failed.length} — ${r.failed[0]}. ${t("Повторите очистку — оставшиеся поды можно удалить ещё раз.")}`, "err");
      else toast(`${t("Очищено")}: ${r.deleted}`);
    } catch (e) {
      toast(String(e), "err");
    }
    refresh();
  }

  /** Deletes everything ticked, one by one, and says what did not go through (#71). */
  async function deletePicked() {
    const objs = items.filter((o) => picked.has(keyOf(o)));
    if (!objs.length) return;
    const names = objs.slice(0, 5).map((o) => o.metadata.name).join(", ");
    const what = `${kind.label} (${objs.length}): ${names}${objs.length > 5 ? `, …` : ""}`;
    const v = await ask(t("Удалить выбранные"),
      `${what}\n${t("в контексте")} ${ctx!.context}. ${t("Для подтверждения введите количество.")}`,
      { input: "", placeholder: String(objs.length), ok: t("Удалить"), danger: true });
    if (v === null) return;
    if (v.trim() !== String(objs.length)) return toast(t("Число не совпало — ничего не удалено"), "err");
    let ok = 0;
    const errors: string[] = [];
    for (const o of objs) {
      try {
        await invoke("k8s_delete", { ctx: ref(), kind: kind.id, namespace: o.metadata.namespace ?? null, name: o.metadata.name, force: false });
        ok++;
        picked.delete(keyOf(o));
      } catch (e) { errors.push(`${o.metadata.name}: ${e}`); }
    }
    toast(errors.length ? `${t("Удалено")}: ${ok}, ${t("с ошибкой")}: ${errors.length} — ${errors[0]}` : `${t("Удалено")}: ${ok}`, errors.length ? "err" : undefined);
    syncPickBar();
    refresh();
  }

  pickBar.addEventListener("click", (e) => {
    const act = (e.target as HTMLElement).closest<HTMLElement>("[data-act]")?.dataset.act;
    if (act === "pick-del") deletePicked();
    if (act === "pick-clear") { picked.clear(); render(); }
  });

  thead.onclick = (e) => {
    const el = e.target as HTMLElement;
    if (el.classList.contains("pick-all")) {
      // the header tick covers what is on screen now, not everything loaded
      const tick = (el as HTMLInputElement).checked;
      // a filter typed a moment ago is still waiting for its pause: apply it before choosing rows,
      // otherwise «выбрать показанные» would grab the rows the filter is about to hide
      if (filterTimer) { clearTimeout(filterTimer); filterTimer = 0; render(); }
      const keys = [...tbody.querySelectorAll<HTMLElement>("tr[data-key]")].map((r) => r.dataset.key!);
      if (tick) keys.forEach((k) => picked.add(k)); else keys.forEach((k) => picked.delete(k));
      render();
      return;
    }
    const th = el.closest("th");
    if (!th || th.classList.contains("pick")) return;
    const i = Number(th.dataset.i);
    sortDir = i === sortCol ? -sortDir : (columns()[i]?.first === "desc" ? -1 : 1);
    sortCol = i;
    resetRowLimit();
    render();
  };
  tbody.onclick = (e) => {
    const el = e.target as HTMLElement;
    const tr = el.closest("tr");
    const o = tr && items.find((x) => keyOf(x) === tr.dataset.key);
    if (!o) return;
    if (el.classList.contains("pick-one")) {
      const k = keyOf(o);
      if ((el as HTMLInputElement).checked) picked.add(k); else picked.delete(k);
      tr!.classList.toggle("picked", picked.has(k));
      syncPickBar();
      return;
    }
    const ra = el.closest<HTMLElement>("[data-ra]")?.dataset.ra;
    if (ra) {
      e.stopPropagation();
      if (ra === "copy") { navigator.clipboard.writeText(o.metadata.name).catch(() => {}); toast(`${t("Скопировано")}: ${o.metadata.name}`); }
      if (ra === "logs") { openDrawer(o); openDrawerTab("Логи"); }
      if (ra === "shell") { if (kind.id === "nodes") nodeShell(o); else execShell(o); }
      if (ra === "del") del(o);
      return;
    }
    openDrawer(o);
  };
  // ----- клавиатура: без мыши (#79) -----
  /** Строка под курсором: ↑/↓ двигают, Enter открывает, Пробел отмечает. */
  let cursor: string | null = null;
  const rowKeys = () => [...tbody.querySelectorAll<HTMLElement>("tr[data-key]")].map((r) => r.dataset.key!);

  function setCursor(key: string | null, scroll = true) {
    cursor = key;
    tbody.querySelectorAll("tr").forEach((r) => r.classList.toggle("cur", !!key && r.dataset.key === key));
    if (scroll && key) tbody.querySelector(`tr[data-key="${CSS.escape(key)}"]`)?.scrollIntoView({ block: "nearest" });
  }
  function moveCursor(delta: number) {
    const keys = rowKeys();
    if (!keys.length) return;
    const at = keys.indexOf(cursor ?? selected ?? "");
    setCursor(keys[Math.min(keys.length - 1, Math.max(0, at < 0 ? (delta > 0 ? 0 : keys.length - 1) : at + delta))]);
  }
  const atCursor = () => items.find((x) => keyOf(x) === cursor);

  life.on(window, "opsdeck-shortcut", (event) => {
    if (root.hidden) return;
    const id = (event as CustomEvent<string>).detail;
    const kinds = () => [...kindList.querySelectorAll<HTMLElement>(".kind-item")];
    if (id === "k8s.prev-kind" || id === "k8s.next-kind") {
      const all = kinds();
      const at = all.findIndex((b) => b.classList.contains("active"));
      const step = id === "k8s.next-kind" ? 1 : -1;
      const next = all[Math.min(all.length - 1, Math.max(0, (at < 0 ? 0 : at) + step))];
      if (!next || next === all[at]) return;
      next.click();
      next.scrollIntoView({ block: "nearest" });
      return;
    }
    const o = atCursor() ?? items.find((x) => keyOf(x) === selected);
    if (id === "k8s.pod-shell") {
      if (o && kind.id === "pods" && !isReadonly()) execShell(o);
      return;
    }
    if (id === "k8s.logs") {
      if (o && (kind.id === "pods" || POD_OWNERS.includes(kind.id))) { openDrawer(o); openDrawerTab("Логи"); }
      return;
    }
    if (id === "k8s.port-forward") {
      if (o && kind.id === "pods") portForward(o, "pod");
      else if (o && kind.id === "services") portForward(o, "svc");
      return;
    }
  });

  life.on<KeyboardEvent>(document, "keydown", (e) => {
    if (root.hidden || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
    // в полях ввода и в терминале стрелки и пробел принадлежат им
    if ((e.target as HTMLElement | null)?.closest("input, textarea, select, .xterm, .cm-editor, dialog")) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      moveCursor(e.key === "ArrowDown" ? 1 : -1);
      return;
    }
    if (e.key === "Enter") {
      const o = atCursor();
      if (!o) return;
      e.preventDefault();
      openDrawer(o);
      return;
    }
    if (e.key === " ") {
      const o = atCursor();
      const box = cursor ? tbody.querySelector<HTMLInputElement>(`tr[data-key="${CSS.escape(cursor)}"] .pick-one`) : null;
      if (!o || !box) return;
      e.preventDefault();
      const k = keyOf(o);
      if (picked.has(k)) picked.delete(k); else picked.add(k);
      box.checked = picked.has(k);
      box.closest("tr")!.classList.toggle("picked", picked.has(k));
      syncPickBar();
    }
  });

  // На 20 тыс. объектов фильтр и сортировка заметны: не перестраиваем таблицу на каждую букву,
  // ждём паузы в наборе (как поиск видов). По blur — сразу, чтобы ошибка селектора была видна.
  let filterTimer = 0;
  const renderSoon = () => {
    clearTimeout(filterTimer);
    filterTimer = window.setTimeout(() => { filterTimer = 0; render(); }, 150);
  };
  const renderNow = () => { clearTimeout(filterTimer); filterTimer = 0; render(); };
  filterIn.oninput = () => { resetRowLimit(); renderSoon(); };
  lfilterIn.oninput = () => { resetRowLimit(); renderSoon(); };
  nfilterIn.oninput = () => { resetRowLimit(); if (kind.id === "pods" && nfilterIn.value.trim() && !nodeLabels.size) void loadNodeLabels(loadSeq); renderSoon(); };
  lfilterIn.onblur = () => { renderNow(); if (lfilterIn.classList.contains("bad")) toast(t(lfilterIn.dataset.err ?? ""), "err"); };
  nfilterIn.onblur = () => { renderNow(); if (nfilterIn.classList.contains("bad")) toast(t(nfilterIn.dataset.err ?? ""), "err"); };

  // ----- drawer -----

  function closeDrawer() {
    drawerCleanup?.();
    drawerCleanup = null;
    drawer.hidden = true;
    splitter.hidden = true;
    selected = null;
    tbody.querySelectorAll("tr.sel").forEach((r) => r.classList.remove("sel"));
  }

  function openDrawer(o: Obj) {
    drawerCleanup?.();
    drawerCleanup = null;
    selected = keyOf(o);
    setCursor(selected, false);
    tbody.querySelectorAll("tr").forEach((r) => r.classList.toggle("sel", r.dataset.key === selected));
    drawer.hidden = false;
    splitter.hidden = false;
    const objNs: string = o.metadata.namespace ?? "";
    $(".obj-title").textContent = `${kind.label.replace(/s$/, "")} ${objNs ? objNs + "/" : ""}${o.metadata.name}`;

    if (kind.source === "rbac") {
      $(".obj-title").textContent = `${o.subjectKind} ${o.metadata.name}`;
      $(".drawer-tabs").innerHTML = "";
      $(".drawer-actions").innerHTML = "";
      drawerBody.innerHTML = `<div class="hist-detail"><p><b>Область:</b> ${esc(o.scope)}</p><p><b>Роль:</b> ${esc(o.role)}</p><p><b>Привязка:</b> ${esc(o.binding)}</p><pre class="ro-text">${esc(o.rights)}</pre></div>`;
      return;
    }

    if (kind.source === "scaling") {
      $(".drawer-tabs").innerHTML = "";
      $(".drawer-actions").innerHTML = "";
      drawerBody.innerHTML = '<div class="hist-detail"><p>' + esc(o.usage) + '</p><p>' + esc(o.message) + '</p></div>';
      return;
    }
    if (kind.source === "issues" || kind.source === "checks") {
      const d: Issue & Finding = o.d;
      $(".obj-title").textContent = `${OBJ_KIND[d.kind] ?? d.kind} ${d.namespace ? d.namespace + "/" : ""}${d.name}`;
      $(".drawer-tabs").innerHTML = "";
      drawerBody.innerHTML = `<div class="hist-detail">
        <div><b class="${d.severity === "critical" ? "bad" : d.severity === "warning" ? "warn" : "muted"}">${esc(t(SEV_LABEL[d.severity]))}</b> · ${esc(t(CAT_LABEL[d.category] ?? d.category))}${d.count > 1 ? ` · ×${d.count}` : ""}</div>
        <h4 class="diag-title">${esc(d.title)}</h4>
        <p>${esc(d.detail)}</p>
        ${d.fix ? `<p><b>${esc(t("Как исправить"))}:</b> ${esc(d.fix)}</p>` : ""}</div>`;
      const actions = $(".drawer-actions");
      actions.innerHTML = "";
      const open = document.createElement("button");
      open.className = "ghost";
      open.textContent = t("Открыть объект");
      open.onclick = () => navigateTo(d.kind, d.namespace, d.name);
      const ai = document.createElement("button");
      ai.className = "ghost";
      ai.textContent = "⇢ AI";
      ai.onclick = () => window.dispatchEvent(new CustomEvent("send-to-ai", { detail: issueForAi(d, ctx?.context ?? "") }));
      actions.append(open, ai);
      return;
    }
    if (kind.source === "history") {
      // a recorded event: its text and where it came from; the object itself may be long gone
      $(".obj-title").textContent = `${o.involvedObject?.kind ?? ""} ${objNs ? objNs + "/" : ""}${o.involvedObject?.name ?? ""}`;
      $(".drawer-tabs").innerHTML = "";
      drawerBody.innerHTML = `<div class="hist-detail">
        <div><b class="${o.type === "Warning" ? "warn" : "muted"}">${esc(o.type ?? "")}</b> · ${esc(o.reason ?? "")} · ×${esc(String(o.count ?? 1))}</div>
        <div class="muted">${esc(t("впервые"))}: ${esc(new Date(o.firstTimestamp).toLocaleString(locale()))} · ${esc(t("последний раз"))}: ${esc(new Date(o.lastTimestamp).toLocaleString(locale()))}</div>
        <pre class="ro-text">${esc(o.message ?? "")}</pre></div>`;
      const actions = $(".drawer-actions");
      actions.innerHTML = "";
      const ai = document.createElement("button");
      ai.className = "ghost";
      ai.textContent = "⇢ AI";
      ai.onclick = () => window.dispatchEvent(new CustomEvent("send-to-ai", { detail: `Событие Kubernetes (${ctx?.context}): ${o.type} ${o.reason} ×${o.count ?? 1} у ${o.involvedObject?.kind}/${o.involvedObject?.name} в ${objNs || "кластере"}, с ${o.firstTimestamp} по ${o.lastTimestamp}:\n${o.message ?? ""}` }));
      actions.appendChild(ai);
      return;
    }
    const tabs: [string, () => void][] = kind.source === "helm"
      ? [["Values", () => showHelm(o, "values")], ["История", () => showHelm(o, "history")], ["Manifest", () => showHelm(o, "manifest")], ["Notes", () => showHelm(o, "notes")]]
      : [["YAML", () => showYaml(o)]];
    if (kind.id === "pods") tabs.unshift(["Логи", () => showLogs(o)]);
    if (["deployments", "statefulsets", "daemonsets", "replicasets", "jobs"].includes(kind.id)) tabs.unshift(["Логи", () => showWorkloadLogs(o)]);
    if (kind.source !== "helm") tabs.unshift(["Детали", () => showDetails(o)]);
    if (kind.id === "applications") tabs.unshift(["Ресурсы", () => showArgoResources(o)]);
    if (POD_OWNERS.includes(kind.id) || kind.id === "nodes") tabs.unshift(["Поды", () => showPods(o)]);
    const tabsEl = $(".drawer-tabs");
    tabsEl.innerHTML = "";
    tabs.forEach(([label, fn], i) => {
      const b = document.createElement("button");
      b.className = "dtab";
      b.textContent = label;
      b.onclick = () => {
        drawerCleanup?.();
        drawerCleanup = null;
        tabsEl.querySelectorAll(".dtab").forEach((x) => x.classList.toggle("active", x === b));
        fn();
      };
      tabsEl.appendChild(b);
      if (i === 0) b.click();
    });

    const actions = $(".drawer-actions");
    actions.innerHTML = "";
    const act = (label: string, fn: () => void, cls = "ghost") => {
      const b = document.createElement("button");
      b.className = cls;
      b.textContent = label;
      b.onclick = fn;
      actions.appendChild(b);
    };
    const ro = isReadonly();
    if (kind.id === "pods" && !ro) {
      act("Shell", () => execShell(o));
    }
    if (kind.id === "nodes" && !ro) act("Shell", () => nodeShell(o));
    if (kind.id === "pods") act("Port-forward", () => portForward(o, "pod"));
    if (kind.id === "services") act("Port-forward", () => portForward(o, "svc"));
    if (kind.id === "applications" && !ro) {
      act("Refresh", () => argo(o, "refresh"));
      act("Sync", () => argo(o, "sync"));
    }
    if (kind.externalSecretKind === "ExternalSecret" && !ro) {
      act(t("Синхронизировать сейчас"), () => forceSyncExternalSecret(o), "primary");
    }
    if (kind.source === "helm") {
      if (!ro) {
        act("Rollback", () => helmRollback(o));
        act("Uninstall", () => helmUninstall(o), "ghost danger");
      }
      return;
    }
    if (!ro) {
      if (["deployments", "statefulsets", "replicasets"].includes(kind.id)) act("Scale", () => scale(o));
      if (["deployments", "statefulsets", "daemonsets"].includes(kind.id)) act("Restart", () => restart(o));
      if (kind.id === "pods") act("Удалить принудительно", () => del(o, true), "ghost danger");
      act("Удалить", () => del(o), "ghost danger");
    }
  }

  type HelmDetail = { values: string; manifest: string; notes: string | null; history: Obj[] };
  let helmCache: { key: string; data: HelmDetail } | null = null;
  async function showHelm(o: Obj, tab: "values" | "history" | "manifest" | "notes") {
    drawerBody.innerHTML = `<div class="yaml-pane"><pre class="ro-text">загрузка…</pre></div>`;
    const pre = drawerBody.querySelector<HTMLElement>("pre")!;
    const key = `${o.metadata.namespace}/${o.metadata.name}/${o.revision}`;
    try {
      if (helmCache?.key !== key) {
        helmCache = { key, data: await invoke<HelmDetail>("k8s_helm_release", { ctx: ref(), namespace: o.metadata.namespace, name: o.metadata.name }) };
      }
      const d = helmCache.data;
      if (tab === "history") {
        drawerBody.innerHTML = `<div class="table-wrap"><table class="res"><thead><tr><th>Ревизия</th><th>Статус</th><th>Chart</th><th>App</th><th>Когда</th><th>Описание</th></tr></thead><tbody>${
          d.history.map((h) => `<tr><td>${esc(h.revision)}</td><td class="${helmStatusCls(h.status)}">${esc(h.status)}</td><td>${esc(h.chart)}</td><td>${esc(h.app_version ?? "")}</td><td>${esc(age(h.updated))}</td><td class="wrap muted">${esc(h.description ?? "")}</td></tr>`).join("")
        }</tbody></table></div>`;
        return;
      }
      pre.textContent = (tab === "values" ? d.values : tab === "manifest" ? d.manifest : d.notes) || t("(пусто)");
    } catch (e) { pre.textContent = String(e); }
  }

  async function helmRollback(o: Obj) {
    const prev = Math.max(1, Number(o.revision) - 1);
    const rev = await ask("Helm rollback", `${o.metadata.namespace}/${o.metadata.name} (${ctx!.context}): на какую ревизию откатить? Текущая — ${o.revision}.`, { input: String(prev), ok: "Откатить" });
    if (!rev || !/^\d+$/.test(rev)) return;
    kubectlTab(`helm rollback ${o.metadata.name}`, ["rollback", o.metadata.name, rev, "-n", o.metadata.namespace], undefined, "helm");
  }

  async function helmUninstall(o: Obj) {
    const v = await ask("Helm uninstall", `Удалить релиз ${o.metadata.namespace}/${o.metadata.name} в контексте ${ctx!.context} вместе со всеми его ресурсами? Для подтверждения введите имя релиза.`,
      { input: "", placeholder: o.metadata.name, ok: "Удалить", danger: true });
    if (v === null) return;
    if (v !== o.metadata.name) return toast("Имя не совпало — ничего не удалено", "err");
    kubectlTab(`helm uninstall ${o.metadata.name}`, ["uninstall", o.metadata.name, "-n", o.metadata.namespace], undefined, "helm");
  }

  // ----- details (re-rendered when the watch delivers a newer version of the object) -----

  let detailsKey: string | null = null;
  let detailsVersion = "";
  let detailsEvents: Obj[] | null = null;
  let eventsAt = 0;
  /** In-flight reads of Secret values: the bulk list/watch carries only key names. */
  const secretLoads = new Map<string, Promise<Record<string, string>>>();

  function secretData(o: Obj): Promise<Record<string, string>> {
    const key = keyOf(o);
    let p = secretLoads.get(key);
    if (!p) {
      p = invoke<Record<string, string>>("k8s_secret_data", { ctx: ref(), namespace: o.metadata.namespace, name: o.metadata.name })
        .finally(() => secretLoads.delete(key));
      secretLoads.set(key, p);
    }
    return p;
  }

  async function showDetails(o: Obj) {
    detailsKey = keyOf(o);
    detailsVersion = "";
    detailsEvents = null;
    drawerCleanup = () => { detailsKey = null; };
    // an explicit visit retries values that could not be read earlier
    delete o.dataError;
    if (kind.id === "secrets" && o.data === undefined) {
      const key = detailsKey;
      drawerBody.innerHTML = `<div class="details"><p class="muted pad">${esc(t("загрузка…"))}</p></div>`;
      try {
        o.data = await secretData(o);
      } catch (e) {
        o.dataError = String(e);
      }
      if (detailsKey !== key) return;
    }
    renderDetails(o);
    loadEvents(o);
  }

  async function loadEvents(o: Obj) {
    eventsAt = Date.now();
    const key = keyOf(o);
    const ev = await invoke<Obj[]>("k8s_object_events", { ctx: ref(), namespace: o.metadata.namespace ?? null, uid: o.metadata.uid }).catch(() => [] as Obj[]);
    if (detailsKey !== key) return;
    detailsEvents = ev;
    detailsVersion = "";
    renderDetails(items.find((x) => keyOf(x) === key) ?? o);
  }

  function renderDetails(o: Obj) {
    // A watch update must not discard text being edited. The captured resourceVersion
    // still makes Save reject a concurrent change; Cancel refreshes to the latest object.
    const editing = drawerBody.querySelector<HTMLTextAreaElement>(".secret-editor");
    if (editing && editing.dataset.uid === o.metadata.uid) return;
    const version = `${o.metadata.resourceVersion}|${detailsEvents?.length ?? -1}`;
    if (version === detailsVersion) return;
    detailsVersion = version;
    const scroll = drawerBody.querySelector(".details")?.scrollTop ?? 0;
    drawerBody.innerHTML = detailsHtml(kind.id, o, detailsEvents);
    const el = drawerBody.querySelector<HTMLElement>(".details")!;
    el.scrollTop = scroll;
    el.onclick = (e) => {
      const a = (e.target as HTMLElement).closest<HTMLElement>(".dlink");
      if (a) return navigateTo(a.dataset.kind!, a.dataset.ns ?? "", a.dataset.name!);
      const copyBtn = (e.target as HTMLElement).closest<HTMLElement>("[data-secret-copy]");
      if (copyBtn) {
        const value = decodeSecret(o.data[copyBtn.dataset.secretCopy!]).text;
        void copyText(value).then(() => toast(t("Скопировано"))).catch(() => toast(t("Не удалось скопировать"), "err"));
        return;
      }
      const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-secret], [data-secret-key]");
      if (!btn) return;
      const secretKey = btn.dataset.secretKey ?? btn.dataset.secret!;
      // the value goes under its key on the full width of the table (a narrow cell broke long values into a column of letters)
      const tr = btn.closest("tr")!;
      if (tr.nextElementSibling?.classList.contains("secret-row")) {
        tr.nextElementSibling.remove();
        tr.querySelector<HTMLElement>(".secret-key")?.classList.remove("is-revealed");
        tr.querySelectorAll<HTMLElement>("[data-secret]:not(.secret-key)").forEach((el) => { el.textContent = "показать"; });
        return;
      }
      const v = decodeSecret(o.data[secretKey]);
      const row = document.createElement("tr");
      row.className = "secret-row";
      const td = row.appendChild(document.createElement("td"));
      td.colSpan = 3;
      if (v.binary) {
        const note = td.appendChild(document.createElement("div"));
        note.className = "muted secret-note";
        note.textContent = v.size ? `Бинарные данные, ${v.size} байт — base64:` : "Не base64 — значение как есть:";
      }
      const copyButton = td.appendChild(document.createElement("button"));
      copyButton.type = "button";
      copyButton.className = "ghost secret-copy";
      copyButton.dataset.secretCopy = secretKey;
      copyButton.textContent = "⧉ Скопировать значение";
      const editButton = td.appendChild(document.createElement("button"));
      editButton.type = "button";
      editButton.className = "ghost";
      editButton.textContent = "Изменить / вставить";
      editButton.disabled = isReadonly();
      editButton.onclick = () => {
        if (td.querySelector(".secret-editor")) return;
        // Capture the context and version before any asynchronous clipboard or API work.
        const targetCtx = ref();
        const editor = document.createElement("textarea");
        editor.className = "secret-editor";
        editor.dataset.uid = o.metadata.uid;
        editor.spellcheck = false;
        editor.autocomplete = "off";
        editor.setAttribute("aria-label", v.binary ? "Новое значение (base64)" : "Новое значение");
        editor.value = v.text;
        const actions = document.createElement("div");
        const paste = document.createElement("button");
        paste.textContent = "Вставить из буфера";
        paste.onclick = async () => {
          try { editor.value = await invoke<string>("clip_read"); }
          catch { toast("Не удалось прочитать буфер обмена", "err"); }
        };
        const cancel = document.createElement("button");
        cancel.textContent = "Отмена";
        cancel.onclick = () => {
          editor.remove(); actions.remove();
          detailsVersion = "";
          renderDetails(items.find((item) => keyOf(item) === keyOf(o)) ?? o);
        };
        const save = document.createElement("button");
        save.className = "primary";
        save.textContent = "Сохранить значение";
        save.onclick = async () => {
          let value: string;
          try {
            value = v.binary ? editor.value.replace(/\s+/g, "") : btoa(Array.from(new TextEncoder().encode(editor.value), (b) => String.fromCharCode(b)).join(""));
            if (v.binary) atob(value);
          } catch { toast("Некорректный base64", "err"); return; }
          save.disabled = paste.disabled = true;
          try {
            await invoke("k8s_secret_set", { ctx: targetCtx, namespace: o.metadata.namespace, name: o.metadata.name,
              key: secretKey, value, resourceVersion: o.metadata.resourceVersion });
            editor.value = "";
            editor.remove(); actions.remove();
            toast("Значение секрета сохранено");
            // Wait for the watch to provide a fresh resourceVersion before editing again.
            editButton.disabled = true;
            code.textContent = decodeSecret(value).text;
            o.data[secretKey] = value;
          } catch { toast("Не удалось сохранить секрет. Проверьте права и обновите объект перед повторной попыткой.", "err"); }
          finally { save.disabled = paste.disabled = false; }
        };
        actions.append(paste, cancel, save);
        td.append(editor, actions);
        editor.focus();
      };
      const code = td.appendChild(document.createElement("pre"));
      code.className = "secret-value";
      code.textContent = v.text;
      tr.after(row);
      tr.querySelector<HTMLElement>(".secret-key")?.classList.add("is-revealed");
      tr.querySelectorAll<HTMLElement>("[data-secret]:not(.secret-key)").forEach((el) => { el.textContent = "скрыть"; });
      detailsVersion = "pinned"; // keep the revealed value until the object actually changes
    };
  }

  /** Jump to another object: switch the resource table (and namespace if needed), then open it. */
  let pendingOpen: { ns: string; name: string } | null = null;
  function navigateTo(kindName: string, ns: string, name: string) {
    const target = allKinds().find((k) => k.id === kindName);
    if (!target) return toast(`Нет таблицы для ${kindName}`, "err");
    pendingOpen = { ns: target.namespaced ? ns : "", name };
    let nsChanged = false;
    if (target.namespaced && nsSel.value && nsSel.value !== ns) {
      nsSel.value = [...nsSel.options].some((o) => o.value === ns) ? ns : "";
      store.set(`ns:${ctx!.file}|${ctx!.context}`, nsSel.value);
      nsChanged = true;
    }
    if (target === kind) {
      if (nsChanged) { closeDrawer(); startWatch(); } else openPending();
      return;
    }
    selectKind(target);
  }
  function openPending() {
    if (!pendingOpen) return;
    const o = items.find((x) => x.metadata.name === pendingOpen!.name && (x.metadata.namespace ?? "") === pendingOpen!.ns);
    if (!o) return;
    pendingOpen = null;
    openDrawer(o);
    tbody.querySelector("tr.sel")?.scrollIntoView({ block: "nearest" });
  }

  /** Called from render(): refresh the open details panel from the live list. */
  function syncDetails() {
    if (!detailsKey || drawer.hidden) return;
    const o = items.find((x) => keyOf(x) === detailsKey);
    if (!o) return;
    if (kind.id === "secrets" && o.data === undefined && o.dataError === undefined) {
      // a watch update replaced the object; its values are not in the list, read them again
      const key = detailsKey;
      void secretData(o).then((data) => {
        o.data = data;
        if (detailsKey === key) renderDetails(o);
      }).catch((e) => {
        o.dataError = String(e);
        if (detailsKey === key) renderDetails(o);
      });
      return;
    }
    if (detailsVersion === "pinned" && o.metadata.resourceVersion === drawerBody.dataset.rv) return;
    drawerBody.dataset.rv = o.metadata.resourceVersion;
    renderDetails(o);
    if (Date.now() - eventsAt > 20000) loadEvents(o);
  }

  /** Pods of this object: a workload's own pods, or everything running on a node (#72). */
  async function showPods(o: Obj) {
    const onNode = kind.id === "nodes";
    const ns = onNode ? null : o.metadata.namespace ?? null;
    drawerBody.innerHTML = `<div class="pods-of"><p class="muted pad">загрузка…</p></div>`;
    const box = drawerBody.querySelector<HTMLElement>(".pods-of")!;
    let list: Obj[];
    try {
      list = await invoke<Obj[]>("k8s_list", { ctx: ref(), kind: "pods", namespace: ns });
    } catch (e) { box.innerHTML = `<p class="err pad">${esc(String(e))}</p>`; return; }
    if (drawerBody.querySelector(".pods-of") !== box) return; // the drawer moved on while we were loading
    const mine = onNode
      ? list.filter((p) => p.spec?.nodeName === o.metadata.name)
      : list.filter((p) => ownerChain(p, o));
    if (!mine.length) {
      box.innerHTML = `<p class="muted pad">${esc(t(onNode ? "На этом узле нет подов" : "Подов нет"))}</p>`;
      return;
    }
    const rows = mine.map((p) => {
      const u = usage.get(`${p.metadata.namespace}/${p.metadata.name}`);
      const st = podStatus(p);
      const restarts = (p.status?.containerStatuses ?? []).reduce((n: number, c: Obj) => n + (c.restartCount ?? 0), 0);
      return `<tr data-pod="${esc(p.metadata.namespace + "/" + p.metadata.name)}">
        <td>${esc(p.metadata.name)}</td>${onNode ? `<td>${esc(p.metadata.namespace ?? "")}</td>` : `<td>${esc(p.spec?.nodeName ?? "")}</td>`}
        <td class="${statusClass(st)}">${esc(st)}</td><td>${restarts || ""}</td>
        <td>${u ? `${u.cpu_m}m` : ""}</td><td>${u ? fmtMem(u.mem) : ""}</td><td>${esc(age(p.metadata.creationTimestamp))}</td></tr>`;
    }).join("");
    box.innerHTML = `<div class="table-wrap"><table class="res"><thead><tr>
      <th>Имя</th><th>${esc(t(onNode ? "Namespace" : "Узел"))}</th><th>Статус</th><th>Рестарты</th><th>CPU</th><th>RAM</th><th>Возраст</th></tr></thead>
      <tbody>${rows}</tbody></table></div>`;
    box.querySelector("tbody")!.addEventListener("click", (e) => {
      const key = (e.target as HTMLElement).closest<HTMLElement>("[data-pod]")?.dataset.pod;
      const pod = key && mine.find((p) => `${p.metadata.namespace}/${p.metadata.name}` === key);
      if (!pod) return;
      // open it in the pods table, where all the actions are
      navigateTo("pods", pod.metadata.namespace ?? "", pod.metadata.name);
    });
  }

  function showArgoResources(o: Obj) {
    const res: Obj[] = o.status?.resources ?? [];
    const cls = (s?: string) => ({ Synced: "ok", OutOfSync: "warn", Healthy: "ok", Progressing: "warn", Degraded: "bad", Missing: "bad" } as Record<string, string>)[s ?? ""] ?? "muted";
    drawerBody.innerHTML = `<div class="table-wrap"><table class="res"><thead><tr><th>Kind</th><th>Namespace</th><th>Имя</th><th>Sync</th><th>Health</th></tr></thead><tbody>${
      res.map((r) => `<tr><td>${esc(r.kind)}</td><td>${esc(r.namespace ?? "")}</td><td>${esc(r.name)}</td><td class="${cls(r.status)}">${esc(r.status ?? "")}</td><td class="${cls(r.health?.status)}">${esc(r.health?.status ?? "")}</td></tr>`).join("")
      || `<tr><td class="muted">Нет данных о ресурсах</td></tr>`
    }</tbody></table></div>`;
  }

  async function forceSyncExternalSecret(o: Obj) {
    if (!ctx || kind.externalSecretKind !== "ExternalSecret" || isReadonly()) return;
    try {
      await invoke("k8s_external_secret_sync", {
        ctx: ref(), kind: kind.id, namespace: o.metadata.namespace, name: o.metadata.name
      });
      toast(`${t("Синхронизация запущена")}: ${o.metadata.name}`);
      refresh();
    } catch (e) {
      toast(String(e), "err");
    }
  }

  async function argo(o: Obj, action: "refresh" | "sync") {
    if (action === "sync" && (await ask("Argo CD sync", `Синхронизировать ${o.metadata.name} (${ctx!.context})? Будет применено состояние из ${argoSrc(o).repoURL ?? "репозитория"}.`, { ok: "Sync" })) === null) return;
    invoke("k8s_argo_action", { ctx: ref(), namespace: o.metadata.namespace, name: o.metadata.name, action })
      .then(() => toast(action === "sync" ? `Sync запущен: ${o.metadata.name}` : `Refresh: ${o.metadata.name}`), (e) => toast(String(e), "err"));
  }

  async function showYaml(o: Obj) {
    const ro = isReadonly();
    drawerBody.innerHTML = `<div class="yaml-pane">
      <div class="cf-panel yaml-find" role="search" hidden>
        <div class="cf-line">
          <span class="cf-lens">⌕</span>
          <input class="cf-input" name="search" spellcheck="false" autocomplete="off" placeholder="${t("Найти в файле")}" aria-label="${t("Найти в файле")}" />
          <span class="cf-count" aria-live="polite"></span>
          <button type="button" class="cf-btn" data-yf="prev" title="${t("Предыдущее совпадение (Shift+Enter)")}" aria-label="${t("Предыдущее совпадение (Shift+Enter)")}">↑</button>
          <button type="button" class="cf-btn" data-yf="next" title="${t("Следующее совпадение (Enter)")}" aria-label="${t("Следующее совпадение (Enter)")}">↓</button>
          <button type="button" class="cf-btn" data-yf="replace-toggle" title="${t("Показать замену (Ctrl+H)")}" aria-label="${t("Показать замену (Ctrl+H)")}" aria-expanded="false"${ro ? " hidden" : ""}>⇄</button>
          <button type="button" class="cf-btn cf-close" data-yf="close" title="${t("Закрыть (Esc)")}" aria-label="${t("Закрыть (Esc)")}">×</button>
        </div>
        <div class="cf-line cf-replace" hidden>
          <span class="cf-lens">→</span>
          <input class="cf-input" name="replace" spellcheck="false" autocomplete="off" placeholder="${t("Заменить на…")}" aria-label="${t("Заменить на…")}" />
          <button type="button" class="cf-act" data-yf="replace-one">${t("Заменить")}</button>
          <button type="button" class="cf-act" data-yf="replace-all">${t("Все совпадения")}</button>
        </div>
        <div class="cf-line cf-opts">
          <button type="button" class="cf-opt" data-yf="case" title="${t("Учитывать регистр")}" aria-label="${t("Учитывать регистр")}">Aa</button>
          <button type="button" class="cf-opt" data-yf="word" title="${t("Слово целиком")}" aria-label="${t("Слово целиком")}">ab|</button>
          <button type="button" class="cf-opt" data-yf="re" title="${t("Регулярное выражение")}" aria-label="${t("Регулярное выражение")}">.*</button>
          <span class="cf-hint">${t("Enter — дальше · Shift+Enter — назад · Esc — закрыть")}</span>
        </div>
      </div>
      <div class="yaml-edit"><div class="yaml-marks" aria-hidden="true"><pre></pre></div><textarea spellcheck="false" class="yaml">загрузка…</textarea></div>
      <div class="yaml-actions"><span class="err yaml-err"></span><span class="muted yaml-info"></span><span class="spacer"></span>
      <button class="ghost" data-y="reload">Перечитать</button><button class="primary" data-y="apply" ${ro ? "disabled title=\"Контекст в режиме только чтения\"" : ""}>Применить</button></div></div>`;
    const pane = drawerBody.querySelector<HTMLElement>(".yaml-pane")!;
    const panel = pane.querySelector<HTMLElement>(".yaml-find")!;
    const findIn = panel.querySelector<HTMLInputElement>("[name=search]")!;
    const replIn = panel.querySelector<HTMLInputElement>("[name=replace]")!;
    const replRow = panel.querySelector<HTMLElement>(".cf-replace")!;
    const countEl = panel.querySelector<HTMLElement>(".cf-count")!;
    const toggleRepl = panel.querySelector<HTMLButtonElement>("[data-yf=replace-toggle]")!;
    const marks = pane.querySelector<HTMLElement>(".yaml-marks")!;
    const marksPre = marks.querySelector<HTMLElement>("pre")!;
    const ta = pane.querySelector<HTMLTextAreaElement>("textarea")!;
    const errEl = pane.querySelector<HTMLElement>(".yaml-err")!;
    const info = pane.querySelector<HTMLElement>(".yaml-info")!;
    const flags = { case: false, word: false, re: false };
    let found: FindRange[] = [];
    let badRegex = false;
    let current = -1;
    let markEls: HTMLElement[] = [];

    const opts = () => ({ caseSensitive: flags.case, wholeWord: flags.word, regexp: flags.re });
    const paintFlags = () => {
      for (const key of ["case", "word", "re"] as const)
        panel.querySelector(`[data-yf=${key}]`)!.setAttribute("aria-pressed", String(flags[key]));
    };
    paintFlags();

    // Подсветка в textarea: прозрачный слой под текстом, повторяющий его переносы и прокрутку.
    // Выделение в самом textarea видно только в фокусе, а поиск должен подсвечивать совпадения
    // всегда — как декорации CodeMirror в IDE.
    const syncScroll = () => {
      marks.scrollTop = ta.scrollTop;
      marks.scrollLeft = ta.scrollLeft;
    };
    const fitMarks = () => {
      const cs = getComputedStyle(ta);
      marksPre.style.fontFamily = cs.fontFamily;
      marksPre.style.fontSize = cs.fontSize;
      marksPre.style.fontWeight = cs.fontWeight;
      marksPre.style.lineHeight = cs.lineHeight;
      marksPre.style.letterSpacing = cs.letterSpacing;
      marksPre.style.padding = cs.padding;
      marksPre.style.tabSize = cs.tabSize;
      marksPre.style.borderStyle = cs.borderStyle;
      marksPre.style.borderWidth = `${cs.borderTopWidth} ${cs.borderRightWidth} ${cs.borderBottomWidth} ${cs.borderLeftWidth}`;
      const bl = parseFloat(cs.borderLeftWidth) || 0;
      const br = parseFloat(cs.borderRightWidth) || 0;
      marksPre.style.width = `${ta.clientWidth + bl + br}px`;
    };
    const paintCurrent = () => {
      markEls.forEach((el, i) => el.classList.toggle("cur", i === current));
    };
    const syncCount = () => {
      countEl.classList.remove("bad");
      if (!findIn.value) { countEl.textContent = ""; countEl.title = ""; return; }
      if (badRegex) { countEl.textContent = t("ошибка в выражении"); countEl.title = ""; countEl.classList.add("bad"); return; }
      if (!found.length) { countEl.textContent = t("нет совпадений"); countEl.title = ""; countEl.classList.add("bad"); return; }
      countEl.textContent = `${current >= 0 ? `${current + 1}/` : ""}${found.length}`;
      countEl.title = t("Совпадений: {}").replace("{}", String(found.length));
    };
    const renderMarks = () => {
      markEls = [];
      if (panel.hidden || !findIn.value || badRegex || !found.length) {
        marksPre.replaceChildren();
      } else {
        const text = ta.value;
        const frag = document.createDocumentFragment();
        let last = 0;
        for (const m of found) {
          if (m.from > last) frag.append(document.createTextNode(text.slice(last, m.from)));
          const el = document.createElement("mark");
          el.textContent = text.slice(m.from, m.to);
          frag.append(el);
          markEls.push(el);
          last = m.to;
        }
        // хвостовой перевод строки: высота слоя не меньше высоты прокрутки textarea
        frag.append(document.createTextNode(`${text.slice(last)}\n`));
        marksPre.replaceChildren(frag);
      }
      fitMarks();
      paintCurrent();
      syncScroll();
    };
    const revealMatch = (el: HTMLElement | undefined) => {
      if (!el) return;
      const top = el.offsetTop;
      const bottom = top + el.offsetHeight;
      if (top < ta.scrollTop + 24) ta.scrollTop = Math.max(0, top - 24);
      else if (bottom > ta.scrollTop + ta.clientHeight - 24) ta.scrollTop = bottom + 24 - ta.clientHeight;
      syncScroll();
    };
    const update = (jump: "from" | "next" | "prev" | null = null) => {
      const res = findMatches(ta.value, findIn.value, opts());
      found = res.matches;
      badRegex = res.error;
      current = found.findIndex((m) => m.from === ta.selectionStart && m.to === ta.selectionEnd);
      if (jump && found.length) {
        const idx = jump === "next"
          ? stepMatch(found, ta.selectionEnd, 1, true)
          : jump === "prev"
            ? stepMatch(found, ta.selectionStart, -1, true)
            : stepMatch(found, ta.selectionStart, 1, true);
        if (idx >= 0) {
          current = idx;
          ta.setSelectionRange(found[idx].from, found[idx].to);
        }
      } else if (jump) {
        current = -1;
      }
      renderMarks();
      syncCount();
      if (jump && current >= 0) revealMatch(markEls[current]);
    };
    const showReplace = (open: boolean) => {
      if (toggleRepl.hidden) return;
      replRow.hidden = !open;
      toggleRepl.setAttribute("aria-expanded", String(open));
      const label = t(open ? "Скрыть замену (Ctrl+H)" : "Показать замену (Ctrl+H)");
      toggleRepl.title = label;
      toggleRepl.setAttribute("aria-label", label);
      (open ? replIn : findIn).focus();
    };
    const closeFind = () => {
      panel.hidden = true;
      marksPre.replaceChildren();
      markEls = [];
      ta.focus();
    };
    const openFind = (replace: boolean) => {
      if (panel.hidden) {
        panel.hidden = false;
        const from = ta.selectionStart, to = ta.selectionEnd;
        const selected = to > from ? ta.value.slice(from, to) : "";
        if (selected && !selected.includes("\n")) findIn.value = selected;
        fitMarks();
      }
      if (replace && !toggleRepl.hidden) {
        if (replRow.hidden) showReplace(true);
        else replIn.focus();
      } else {
        findIn.focus();
        findIn.select();
      }
      update("from");
    };
    const replaceOne = () => {
      if (ro || !findIn.value || badRegex || !found.length) return;
      const target = found[current];
      if (!target) { update("next"); return; }
      const before = ta.value;
      const res = replaceMatch(before, findIn.value, opts(), replIn.value, target);
      if (!res.count) return;
      // позиция сразу после вставленной замены: следующее совпадение ищем с неё
      const after = target.to + (res.text.length - before.length);
      ta.value = res.text;
      update(null);
      if (found.length) {
        const idx = stepMatch(found, after, 1, true);
        current = idx;
        ta.setSelectionRange(found[idx].from, found[idx].to);
      } else {
        current = -1;
        ta.setSelectionRange(Math.min(after, ta.value.length), Math.min(after, ta.value.length));
      }
      renderMarks();
      syncCount();
      revealMatch(markEls[current]);
    };
    const replaceAll = () => {
      if (ro || !findIn.value || badRegex || !found.length) return;
      const res = replaceAllMatches(ta.value, findIn.value, opts(), replIn.value);
      if (!res.count) return;
      const caret = Math.min(ta.selectionStart, res.text.length);
      ta.value = res.text;
      ta.setSelectionRange(caret, caret);
      update(null);
      toast(t("Заменено совпадений: {}").replace("{}", String(res.count)));
    };

    const read = async () => {
      ta.value = await invoke<string>("k8s_get_yaml", { ctx: ref(), kind: kind.id, namespace: o.metadata.namespace ?? null, name: o.metadata.name });
      info.textContent = `${t("прочитано в")} ${new Date().toLocaleTimeString(locale())}`;
      if (!panel.hidden) update("from");
    };
    const load = async () => {
      errEl.textContent = "";
      try {
        await read();
      } catch (e) {
        errEl.textContent = `${t("не удалось прочитать")}: ${e}`;
        info.textContent = "";
      }
    };
    ta.addEventListener("scroll", syncScroll);
    ta.addEventListener("input", () => { if (!panel.hidden) update(null); });
    ta.addEventListener("select", () => {
      if (panel.hidden) return;
      const idx = found.findIndex((m) => m.from === ta.selectionStart && m.to === ta.selectionEnd);
      if (idx !== current) { current = idx; paintCurrent(); syncCount(); }
    });
    ta.addEventListener("keydown", (e) => {
      if (e.key === "Tab") { e.preventDefault(); ta.setRangeText("  ", ta.selectionStart, ta.selectionEnd, "end"); return; }
      if (e.key === "Escape" && !panel.hidden) { e.preventDefault(); closeFind(); }
    });
    // Ctrl+F / Ctrl+H по физической клавише (раскладка не важна), даже если фокус на вкладке или кнопке
    const onYamlKey = (e: KeyboardEvent) => {
      if (root.hidden || e.isComposing || e.altKey || e.shiftKey || !pane.isConnected || !ta.offsetParent) return;
      if (!(e.ctrlKey || e.metaKey) || (e.code !== "KeyF" && e.code !== "KeyH")) return;
      const tgt = e.target as HTMLElement | null;
      if (tgt?.closest("dialog, .xterm")) return;
      if (tgt?.closest("input, textarea, select") && !tgt.closest(".yaml-pane")) return;
      e.preventDefault();
      e.stopPropagation();
      openFind(e.code === "KeyH");
    };
    document.addEventListener("keydown", onYamlKey, true);
    panel.addEventListener("input", (e) => { if (e.target === findIn) update("from"); });
    panel.addEventListener("mousedown", (e) => {
      if ((e.target as HTMLElement).closest("button")) e.preventDefault();
    });
    panel.addEventListener("keydown", (e) => {
      if (e.isComposing) return;
      if (e.key === "Escape") { e.preventDefault(); closeFind(); return; }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.code === "KeyH") {
        e.preventDefault();
        if (!toggleRepl.hidden) showReplace(replRow.hidden);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.code === "KeyF") {
        e.preventDefault();
        findIn.focus();
        findIn.select();
        return;
      }
      if (e.key !== "Enter" || e.ctrlKey || e.metaKey || e.altKey) return;
      if ((e.target as HTMLElement).tagName !== "INPUT") return;
      e.preventDefault();
      if (e.target === replIn) {
        replaceOne();
        replIn.focus();
      } else {
        update(e.shiftKey ? "prev" : "next");
        findIn.focus();
      }
    });
    panel.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-yf]");
      if (!btn) return;
      switch (btn.dataset.yf) {
        case "prev": update("prev"); findIn.focus(); break;
        case "next": update("next"); findIn.focus(); break;
        case "replace-toggle": showReplace(replRow.hidden); break;
        case "close": closeFind(); break;
        case "replace-one": replaceOne(); replIn.focus(); break;
        case "replace-all": replaceAll(); replIn.focus(); break;
        case "case": flags.case = !flags.case; paintFlags(); update("from"); break;
        case "word": flags.word = !flags.word; paintFlags(); update("from"); break;
        case "re": flags.re = !flags.re; paintFlags(); update("from"); break;
      }
    });
    const resizeObs = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => { fitMarks(); syncScroll(); });
    resizeObs?.observe(ta);
    drawerCleanup = () => {
      resizeObs?.disconnect();
      document.removeEventListener("keydown", onYamlKey, true);
    };
    drawerBody.querySelector<HTMLElement>("[data-y=reload]")!.onclick = load;
    drawerBody.querySelector<HTMLElement>("[data-y=apply]")!.onclick = async () => {
      if ((await ask("Применить изменения", `Применить YAML к ${o.metadata.name} в контексте ${ctx!.context}?`, { ok: "Применить" })) === null) return;
      try {
        await invoke("k8s_apply_yaml", { ctx: ref(), kind: kind.id, namespace: o.metadata.namespace ?? null, yaml: ta.value });
        toast("Применено");
        errEl.textContent = "";
        // перечитываем, чтобы видеть, что в кластере на самом деле; если связь оборвалась — говорим
        // об этом прямо, иначе прежний текст на экране выглядит как откат изменений (из отчёта)
        try {
          await read();
        } catch (err) {
          errEl.textContent = `${t("Применено, но перечитать не удалось")}: ${err} — ${t("связь с кластером нестабильна, на экране прежний текст")}`;
          info.textContent = "";
          toast(t("Применено, но проверить не удалось: связь с кластером прервалась"), "err");
        }
        refresh();
      } catch (e) {
        errEl.textContent = `${t("Не применилось")}: ${e}`;
        toast(`${t("Не применилось")}: ${e}`, "err");
      }
    };
    await load();
  }

  /** Гистограмма над логами (#73): столбики по времени, красным — ошибки. Клик оставляет окно. */
  const HIST_HTML = `<div class="log-hist" hidden><div class="lh-bars"></div><div class="lh-note muted"></div></div>`;

  function mountHist(view: LogView, redrawFilter: () => void) {
    const box = drawerBody.querySelector<HTMLElement>(".log-hist")!;
    const bars = box.querySelector<HTMLElement>(".lh-bars")!;
    const note = box.querySelector<HTMLElement>(".lh-note")!;
    const fmt = (ms: number) => new Date(ms).toLocaleTimeString(locale(), { hour12: false });
    let shown: Bucket[] = [];
    let timer = 0;

    const draw = () => {
      shown = buckets(view.timeline(), 60);
      box.hidden = shown.length === 0;
      if (!shown.length) return;
      const max = Math.max(...shown.map((b) => b.error + b.warn + b.info));
      const win = view.window;
      bars.innerHTML = shown.map((b, i) => {
        const n = b.error + b.warn + b.info;
        const h = Math.round((n / max) * 100);
        const part = (c: number) => (n ? (c / n) * h : 0);
        const active = win && b.from >= win[0] && b.to <= win[1];
        // доли рисуем только когда они есть: пустой span сбивал бы и вид, и поиск по разметке
        const seg = (cls: string, c: number) => (c ? `<span class="${cls}" style="height:${part(c)}%"></span>` : "");
        return `<button class="lh-bar${active ? " active" : ""}${n ? "" : " empty"}" data-b="${i}" title="${esc(bucketTitle(b, fmt))}" style="height:${h}%">
          ${seg("lh-err", b.error)}${seg("lh-warn", b.warn)}</button>`;
      }).join("");
      const total = shown.reduce((x, b) => x + b.error + b.warn + b.info, 0);
      const errs = shown.reduce((x, b) => x + b.error, 0);
      note.textContent = win
        ? `${t("окно")}: ${fmt(win[0])}–${fmt(win[1])} · ${t("клик по столбику снимет")}`
        : `${fmt(shown[0].from)}–${fmt(shown.at(-1)!.to + 1)} · ${t("строк")} ${total}${errs ? `, ${t("ошибок")} ${errs}` : ""}`;
    };

    bars.onclick = (e) => {
      const i = Number((e.target as HTMLElement).closest<HTMLElement>("[data-b]")?.dataset.b);
      const b = shown[i];
      if (!b) return;
      const win = view.window;
      const same = win && b.from >= win[0] && b.to <= win[1];
      view.setFilter(drawerBody.querySelector<HTMLInputElement>(".lf")!.value, undefined, same ? null : [b.from, b.to]);
      redrawFilter();
      draw();
    };
    // перерисовка не чаще раза в полсекунды: строки идут потоком
    const schedule = () => { if (!timer) timer = window.setTimeout(() => { timer = 0; draw(); }, 500); };
    return { draw, schedule, stop: () => clearTimeout(timer) };
  }

  function showLogs(o: Obj) {
    const containers: string[] = [...(o.spec.initContainers ?? []), ...o.spec.containers].map((c: Obj) => c.name);
    drawerBody.innerHTML = `<div class="logs-pane">
      <div class="logs-bar">
        <select class="lc">${containers.map((c) => `<option ${c === o.spec.containers[0].name ? "selected" : ""}>${esc(c)}</option>`).join("")}</select>
        <select class="lt"><option value="100">100 строк</option><option value="500" selected>500 строк</option><option value="2000">2000 строк</option><option value="10000">10000 строк</option></select>
        <label class="muted"><input type="checkbox" class="lp" /> previous</label>
        <label class="muted"><input type="checkbox" class="lts" /> время</label>
        <label class="muted" title="График: сколько строк было в каждом отрезке времени, красным — ошибки"><input type="checkbox" class="lh" checked /> график</label>
        <input class="lf" placeholder="фильтр…" spellcheck="false" />
        <span class="spacer"></span>
        <span class="lstate muted"></span>
        <button class="ghost" data-l="stream" title="Остановить получение логов">Остановить</button>
        <button class="ghost" data-l="save" title="Сохранить показанные строки в файл">${icon("folderOpen", 14)} В файл</button>
        <button class="ghost" data-l="ai" title="Отправить выделение (или последние 150 строк) в AI-панель">⇢ в AI</button>
        <button class="ghost" data-l="clear">Очистить</button>
      </div>
      ${HIST_HTML}
      <div class="logs-term"></div></div>`;
    const q = <T extends HTMLElement>(s: string) => drawerBody.querySelector<T>(s)!;
    const term = new Terminal({ fontFamily: "'JetBrains Mono', 'Fira Code', monospace", fontSize: 12, scrollback: 50000,
      convertEol: true, disableStdin: true, theme: { background: "#0f1117", foreground: "#d6deeb", selectionBackground: "#2b3a55" } });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(q(".logs-term"));
    // Панель могли перерисовать или закрыть, а вызов ResizeObserver уже стоял в очереди: у
    // выброшенного терминала нет рендерера, и fit() падал на чтении его размеров (журнал, WebKit).
    let gone = false;
    const safeFit = () => {
      const el = drawerBody.querySelector<HTMLElement>(".logs-term");
      if (gone || !el?.clientWidth || !el.clientHeight) return;
      try {
        fit.fit();
      } catch {
        /* рендерер ещё не готов — размеры поправятся следующим вызовом */
      }
    };
    const ro = new ResizeObserver(safeFit);
    ro.observe(q(".logs-term"));

    let id = `log${Date.now()}`;
    let unlisten: UnlistenFn[] = [];
    const state = q(".lstate");
    const view = new LogView(term);
    const hist = mountHist(view, safeFit);
    const stop = () => { invoke("k8s_logs_stop", { id }); unlisten.forEach((u) => u()); unlisten = []; };
    let streaming = true;
    let generation = 0;
    const streamButton = q<HTMLButtonElement>("[data-l=stream]");
    const pause = () => {
      streaming = false;
      generation++;
      stop();
      state.textContent = "остановлено";
      streamButton.textContent = "Продолжить";
      streamButton.title = "Снова получать логи";
    };
    let ft = 0;
    q<HTMLInputElement>(".lf").oninput = () => { clearTimeout(ft); ft = window.setTimeout(() => { view.setFilter(q<HTMLInputElement>(".lf").value); hist.draw(); }, 150); };
    q<HTMLInputElement>(".lh").onchange = () => {
      const on = q<HTMLInputElement>(".lh").checked;
      q(".log-hist").hidden = !on;
      if (on) hist.draw();
      // график скрыли — его окно времени снимаем, иначе часть строк пропала бы без видимой причины
      else if (view.window) view.setFilter(q<HTMLInputElement>(".lf").value, undefined, null);
    };

    const start = async () => {
      const current = ++generation;
      stop();
      const streamId = id = `log${Date.now()}-${current}`;
      view.clear();
      state.textContent = "подключение…";
      const us = [
        await listen<string[]>(k8sLog(streamId), (e) => {
          // метки времени просим всегда — на них держится график; в строках их видно по галочке «время»
          const withTs = q<HTMLInputElement>(".lts").checked;
          view.add(e.payload.map((raw) => {
            const p = parseLogLine(raw);
            return { text: withTs ? raw : p.text, time: p.time, level: p.level };
          }));
          state.textContent = "● live";
          hist.schedule();
        }),
        await listen<string | null>(k8sLogEnd(streamId), (e) => { if (current === generation && streaming) state.textContent = e.payload ? `ошибка: ${e.payload}` : "поток завершён"; hist.draw(); }),
      ];
      // the drawer was closed while the listeners were being registered: they would outlive it
      if (gone || !streaming || current !== generation) { us.forEach((u) => u()); return; }
      unlisten = us;
      try {
        await invoke("k8s_logs_start", { ctx: ref(), id: streamId, req: {
          namespace: o.metadata.namespace, pod: o.metadata.name, container: q<HTMLSelectElement>(".lc").value,
          tail: Number(q<HTMLSelectElement>(".lt").value), previous: q<HTMLInputElement>(".lp").checked,
          timestamps: true } });
      } catch (e) {
        if (streaming && current === generation && !gone) {
          state.textContent = "";
          term.write(`\x1b[31m${String(e)}\x1b[0m\n`);
        }
      }
      if (gone || !streaming || current !== generation) invoke("k8s_logs_stop", { id: streamId });
    };
    [".lc", ".lt", ".lp", ".lts"].forEach((s) => q(s).addEventListener("change", () => { if (streaming) void start(); }));
    streamButton.onclick = () => {
      if (streaming) pause();
      else { streaming = true; streamButton.textContent = "Остановить"; streamButton.title = "Остановить получение логов"; void start(); }
    };
    q<HTMLElement>("[data-l=clear]").onclick = () => view.clear();
    q<HTMLElement>("[data-l=ai]").onclick = () => {
      const text = view.tail();
      if (text) window.dispatchEvent(new CustomEvent("send-to-ai", { detail: `Логи пода ${o.metadata.namespace}/${o.metadata.name} (${ctx!.context}):\n${text}` }));
    };
    q<HTMLElement>("[data-l=save]").onclick = () => saveLogs(`${o.metadata.name}-${q<HTMLSelectElement>(".lc").value}`, view);
    drawerCleanup = () => { gone = true; stop(); hist.stop(); ro.disconnect(); term.dispose(); };
    requestAnimationFrame(() => { safeFit(); start(); });
  }

  /** Saves what the log view shows (filter included) to a file the user picks (#75). */
  async function saveLogs(name: string, view: LogView) {
    const text = view.all();
    if (!text) return toast(t("Нечего сохранять: строк нет"), "err");
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
    try {
      const path = await invoke<string | null>("k8s_save_text", { name: `${name}-${stamp}.log`, text });
      if (path) toast(`${t("Сохранено")}: ${path}`);
    } catch (e) { toast(String(e), "err"); }
  }

  /** Logs of every pod of a Deployment/StatefulSet/DaemonSet/ReplicaSet/Job, merged, one color per pod. */
  function showWorkloadLogs(o: Obj) {
    const containers: string[] = (o.spec?.template?.spec?.containers ?? []).map((c: Obj) => c.name);
    drawerBody.innerHTML = `<div class="logs-pane">
      <div class="logs-bar">
        <select class="lc"><option value="">все контейнеры</option>${containers.map((c) => `<option>${esc(c)}</option>`).join("")}</select>
        <select class="lt"><option value="50">50 строк на под</option><option value="200" selected>200 строк на под</option><option value="1000">1000 строк на под</option></select>
        <label class="muted"><input type="checkbox" class="lts" /> время</label>
        <select class="lpod"><option value="">все поды</option></select>
        <input class="lf" placeholder="фильтр…" spellcheck="false" />
        <span class="spacer"></span>
        <span class="lstate muted"></span>
        <button class="ghost" data-l="stream" title="Остановить получение логов">Остановить</button>
        <button class="ghost" data-l="save" title="Сохранить показанные строки в файл">${icon("folderOpen", 14)} В файл</button>
        <button class="ghost" data-l="ai" title="Отправить выделение (или последние 150 строк) в AI-панель">⇢ в AI</button>
        <button class="ghost" data-l="clear">Очистить</button>
      </div>
      <div class="logs-term"></div></div>`;
    const q = <T extends HTMLElement>(s: string) => drawerBody.querySelector<T>(s)!;
    const term = new Terminal({ fontFamily: "'JetBrains Mono', 'Fira Code', monospace", fontSize: 12, scrollback: 50000,
      convertEol: true, disableStdin: true, theme: { background: "#0f1117", foreground: "#d6deeb", selectionBackground: "#2b3a55" } });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(q(".logs-term"));
    // Панель могли перерисовать или закрыть, а вызов ResizeObserver уже стоял в очереди: у
    // выброшенного терминала нет рендерера, и fit() падал на чтении его размеров (журнал, WebKit).
    let gone = false;
    const safeFit = () => {
      const el = drawerBody.querySelector<HTMLElement>(".logs-term");
      if (gone || !el?.clientWidth || !el.clientHeight) return;
      try {
        fit.fit();
      } catch {
        /* рендерер ещё не готов — размеры поправятся следующим вызовом */
      }
    };
    const ro = new ResizeObserver(safeFit);
    ro.observe(q(".logs-term"));

    let id = `wlog${Date.now()}`;
    const view = new LogView(term);
    const state = q(".lstate"), podSel = q<HTMLSelectElement>(".lpod"), filter = q<HTMLInputElement>(".lf");
    let unlisten: UnlistenFn[] = [];
    // pod names share the workload prefix: show only the distinguishing tail
    const short = (pod: string) => pod.startsWith(o.metadata.name + "-") ? pod.slice(o.metadata.name.length + 1) : pod;
    let width = 8;
    const stop = () => { invoke("k8s_logs_stop", { id }); unlisten.forEach((u) => u()); unlisten = []; };
    let streaming = true;
    let generation = 0;
    const streamButton = q<HTMLButtonElement>("[data-l=stream]");
    const pause = () => {
      streaming = false;
      generation++;
      stop();
      state.textContent = "остановлено";
      streamButton.textContent = "Продолжить";
      streamButton.title = "Снова получать логи";
    };
    const applyFilter = () => view.setFilter(filter.value, podSel.value);

    const start = async () => {
      const current = ++generation;
      stop();
      const streamId = id = `wlog${Date.now()}-${current}`;
      view.clear();
      state.textContent = "ищу поды…";
      const showContainer = !q<HTMLSelectElement>(".lc").value && containers.length > 1;
      const us = [
        await listen<{ pod: string; container: string; line: string }[]>(k8sLog(streamId), (e) => {
          view.add(e.payload.map((l) => {
            const tag = showContainer ? `${short(l.pod)}/${l.container}` : short(l.pod);
            width = Math.max(width, tag.length);
            return { pod: l.pod, text: `\x1b[${podColor(l.pod)}m${tag.padEnd(width)}\x1b[0m \x1b[2m│\x1b[0m ${l.line}` };
          }));
        }),
        await listen<string[]>(k8sLogPods(streamId), (e) => {
          const pods = e.payload;
          state.textContent = pods.length ? `● ${pods.length} ${pods.length === 1 ? "под" : pods.length < 5 ? "пода" : "подов"}` : "подов нет";
          state.title = pods.join("\n") + (pods.length > 40 ? "\n(логи читаются с первых 40)" : "");
          const cur = podSel.value;
          podSel.innerHTML = `<option value="">все поды</option>` + pods.map((p) => `<option value="${esc(p)}">${esc(short(p))}</option>`).join("");
          podSel.value = pods.includes(cur) ? cur : "";
        }),
      ];
      // the drawer was closed while the listeners were being registered: they would outlive it
      if (gone || !streaming || current !== generation) { us.forEach((u) => u()); return; }
      unlisten = us;
      try {
        await invoke("k8s_logs_workload_start", { ctx: ref(), id: streamId, req: {
          kind: kind.id, namespace: o.metadata.namespace, name: o.metadata.name,
          container: q<HTMLSelectElement>(".lc").value || null, tail: Number(q<HTMLSelectElement>(".lt").value),
          timestamps: q<HTMLInputElement>(".lts").checked } });
      } catch (e) {
        if (streaming && current === generation && !gone) {
          state.textContent = "";
          term.write(`\x1b[31m${String(e)}\x1b[0m\n`);
        }
      }
      if (gone || !streaming || current !== generation) invoke("k8s_logs_stop", { id: streamId });
    };
    [".lc", ".lt", ".lts"].forEach((sel) => q(sel).addEventListener("change", () => { if (streaming) void start(); }));
    streamButton.onclick = () => {
      if (streaming) pause();
      else { streaming = true; streamButton.textContent = "Остановить"; streamButton.title = "Остановить получение логов"; void start(); }
    };
    podSel.onchange = applyFilter;
    let ft = 0;
    filter.oninput = () => { clearTimeout(ft); ft = window.setTimeout(applyFilter, 150); };
    q<HTMLElement>("[data-l=clear]").onclick = () => view.clear();
    q<HTMLElement>("[data-l=ai]").onclick = () => {
      const text = view.tail();
      if (text) window.dispatchEvent(new CustomEvent("send-to-ai", { detail: `Логи ${kind.label} ${o.metadata.namespace}/${o.metadata.name}, все поды (${ctx!.context}):\n${text}` }));
    };
    q<HTMLElement>("[data-l=save]").onclick = () => saveLogs(o.metadata.name, view);
    drawerCleanup = () => { gone = true; stop(); ro.disconnect(); term.dispose(); };
    requestAnimationFrame(() => { safeFit(); start(); });
  }

  // ----- actions -----

  async function kubectlTab(title: string, args: string[], nsForShell?: string, program = "kubectl") {
    try {
      const path = await invoke<string>("k8s_shell_config", { ctx: ref(), namespace: nsForShell ?? null });
      const detail: OpenTerminalDetail = args.length
        ? { title, program, args, env: { KUBECONFIG: path }, keepOpen: true }
        : { title, env: { KUBECONFIG: path } };
      window.dispatchEvent(new CustomEvent("open-terminal", { detail }));
    } catch (e) { toast(String(e), "err"); }
  }

  function execShell(o: Obj) {
    const chosen = selected === keyOf(o) ? drawerBody.querySelector<HTMLSelectElement>(".lc")?.value : undefined;
    const c = o.spec.containers.find((c: Obj) => c.name === chosen)?.name ?? o.spec.containers[0].name;
    kubectlTab(`⎈ ${o.metadata.name}`, ["exec", "-it", "-n", o.metadata.namespace, o.metadata.name, "-c", c, "--",
      "sh", "-c", "command -v bash >/dev/null && exec bash || exec sh"]);
  }

  /**
   * Shell on a node: `kubectl debug node/<name>` starts a temporary pod on it with the host's root at /host
   * (needs Kubernetes 1.25+ and the right to create pods in the namespace). The pod is removed when the
   * tab closes; its name is printed by kubectl.
   */
  async function nodeShell(o: Obj) {
    const name = o.metadata.name;
    const img = store.get("debug-image") || "busybox:1.36";
    const v = await ask(t("Shell на узле"), `${t("На узле")} ${name} ${t("будет запущен временный под")} (kubectl debug) ${t("с образом")} ${img}; ${t("файловая система узла — в /host. Под удалится вместе с вкладкой.")}`,
      { input: img, ok: t("Запустить") });
    if (v === null) return;
    const image = v.trim() || img;
    store.set("debug-image", image);
    kubectlTab(`⎈ ${name}`, ["debug", `node/${name}`, "-it", "--image", image, "--profile", "sysadmin", "--",
      "sh", "-c", "command -v bash >/dev/null && exec bash || exec sh"]);
  }

  async function portForward(o: Obj, type: "pod" | "svc") {
    const port = type === "svc" ? o.spec.ports?.[0]?.port : o.spec.containers.flatMap((c: Obj) => c.ports ?? [])[0]?.containerPort;
    const spec = await ask("Port-forward", `${type}/${o.metadata.name} → localhost. Формат: локальный:удалённый`, { input: port ? `${port}:${port}` : "8080:80", ok: "Запустить" });
    if (!spec || !/^\d+(:\d+)?$/.test(spec)) return;
    kubectlTab(`⇄ ${o.metadata.name} ${spec}`, ["port-forward", "-n", o.metadata.namespace, `${type}/${o.metadata.name}`, spec]);
  }

  async function scale(o: Obj) {
    const v = await ask("Scale", `${o.metadata.namespace}/${o.metadata.name} (${ctx!.context}): число реплик`, { input: String(o.spec.replicas ?? 1), ok: "Применить" });
    if (v === null || !/^\d+$/.test(v)) return;
    invoke("k8s_scale", { ctx: ref(), kind: kind.id, namespace: o.metadata.namespace, name: o.metadata.name, replicas: Number(v) })
      .then(() => { toast(`Scale → ${v}`); refresh(); }, (e) => toast(String(e), "err"));
  }

  async function restart(o: Obj) {
    if ((await ask("Rollout restart", `Перезапустить ${o.metadata.namespace}/${o.metadata.name} в контексте ${ctx!.context}?`, { ok: "Перезапустить" })) === null) return;
    invoke("k8s_restart", { ctx: ref(), kind: kind.id, namespace: o.metadata.namespace, name: o.metadata.name })
      .then(() => { toast("Restart запущен"); refresh(); }, (e) => toast(String(e), "err"));
  }

  async function del(o: Obj, force = false) {
    const full = `${o.metadata.namespace ? o.metadata.namespace + "/" : ""}${o.metadata.name}`;
    // already being deleted: only a stuck pod should be forced, a normal shutdown must finish
    const since = o.metadata.deletionTimestamp as string | undefined;
    if (kind.id === "pods" && (since || force)) {
      const term = since ? terminatingFor(o) : null;
      const stuck = !!term && term.secs >= term.grace + STUCK_BUFFER_SECS;
      // a plain delete of a pod that is still shutting down normally changes nothing useful
      if (!force && term && !stuck) {
        toast(`Под ${full} уже завершается штатно (${term.secs} с из ${term.grace} с) — он исчезнет сам. Принудительно удаляйте, только если он завис.`);
        return;
      }
      const mins = term ? Math.round(term.secs / 60) : 0;
      const node = o.spec?.nodeName ? `узел ${o.spec.nodeName}` : "узел";
      let title: string;
      let message: string;
      if (term && stuck) {
        title = "Под завис в Terminating";
        message = `${full} удаляется уже ${mins < 120 ? `${mins} мин` : `${Math.round(mins / 60)} ч`}: ${node} не подтверждает остановку — обычно он выключен или не на связи. ` +
          `Можно удалить принудительно (как kubectl delete --grace-period=0 --force): объект исчезнет сразу, но если узел вернётся, контейнер может ещё поработать, пока kubelet его не уберёт. ` +
          `Для подтверждения введите имя пода.`;
      } else if (term) {
        title = "Под ещё завершается";
        message = `Под ${full} ещё завершается штатно: прошло ${term.secs} с из ${term.grace} с grace-периода. Принудительное удаление (--grace-period=0 --force) оборвёт плавную остановку контейнеров. Для подтверждения введите имя пода.`;
      } else {
        title = "Удалить под принудительно";
        message = `Удалить под ${full} в контексте ${ctx!.context} принудительно? Это как kubectl delete --grace-period=0 --force: объект исчезнет из кластера сразу, контейнеры не получат время на плавную остановку. Для подтверждения введите имя пода.`;
      }
      const v = await ask(title, message,
        { input: "", placeholder: o.metadata.name, ok: "Удалить принудительно", danger: true });
      if (v !== o.metadata.name) { if (v !== null) toast("Имя не совпало — ничего не удалено", "err"); return; }
      invoke("k8s_delete", { ctx: ref(), kind: kind.id, namespace: o.metadata.namespace ?? null, name: o.metadata.name, force: true })
        .then(() => { toast(`Удалено принудительно: ${full}`); closeDrawer(); refresh(); }, (e) => toast(String(e), "err"));
      return;
    }
    const v = await ask("Удаление", `Удалить ${kind.label.replace(/s$/, "")} ${full} в контексте ${ctx!.context}? Для подтверждения введите имя объекта.`,
      { input: "", placeholder: o.metadata.name, ok: "Удалить", danger: true });
    if (v !== o.metadata.name) { if (v !== null) toast("Имя не совпало — ничего не удалено", "err"); return; }
    invoke("k8s_delete", { ctx: ref(), kind: kind.id, namespace: o.metadata.namespace ?? null, name: o.metadata.name, force: false })
      .then(() => {
        toast(kind.id === "pods" ? `Удаление запущено: ${full}` : `Удалено: ${full}`);
        closeDrawer();
        refresh();
      }, (e) => toast(String(e), "err"));
  }

  // ----- import -----

  type ImportResult = { count: number; exec: string[] };
  /** kubeconfigs can run programs to fetch credentials: make that visible for imported files. */
  function warnExec(cmds: string[]) {
    if (!cmds.length) return;
    ask("Kubeconfig запускает команды",
      `При подключении к этому кластеру будет выполнено: ${cmds.join(" ; ")}. Так работают aws/gcloud/kubelogin и т.п. ` +
      `Если файл получен не из доверенного источника — удалите контекст и не подключайтесь.`, { ok: "Понятно" });
  }

  const dialog = $<HTMLDialogElement>(".import-dialog");
  const dform = dialog.querySelector("form")!;
  const sysList = dialog.querySelector<HTMLElement>(".sys-list")!;
  let sysCtx: CtxInfo[] = [];
  async function openImport() {
    dform.reset();
    dform.querySelector<HTMLElement>(".form-err")!.textContent = "";
    dialog.showModal();
    sysCtx = await invoke<CtxInfo[]>("k8s_system_contexts").catch(() => []);
    // already copied = same context name and API server in OpsDeck's store
    const have = new Set(contexts.filter((c) => c.source === "opsdeck").map((c) => `${c.context}|${c.server}`));
    sysList.innerHTML = sysCtx.length ? sysCtx.map((c, i) => {
      const dup = have.has(`${c.context}|${c.server}`);
      return `<label class="sys-item"><input type="checkbox" data-i="${i}" ${dup ? "disabled" : ""} />
        <span class="ctx-name">${esc(c.context)}</span><span class="muted">${esc(c.server.replace(/^https?:\/\//, ""))}</span>
        ${dup ? `<span class="badge">уже есть</span>` : ""}</label>`;
    }).join("") : `<p class="muted">В ~/.kube/config контекстов нет.</p>`;
  }
  $("[data-act=import]").onclick = openImport;
  dform.addEventListener("submit", async (e) => {
    const act = (e.submitter as HTMLButtonElement | null)?.value;
    if (act === "sys") {
      e.preventDefault();
      const chosen = [...sysList.querySelectorAll<HTMLInputElement>("input:checked")].map((cb) => sysCtx[Number(cb.dataset.i)]);
      if (!chosen.length) { dform.querySelector<HTMLElement>(".form-err")!.textContent = "Отметьте хотя бы один контекст"; return; }
      try {
        const byFile = new Map<string, string[]>();
        chosen.forEach((c) => byFile.set(c.file, [...(byFile.get(c.file) ?? []), c.context]));
        for (const [file, names] of byFile) await invoke("k8s_import_contexts", { file, contexts: names });
        dialog.close();
        toast(`Скопировано в OpsDeck: ${chosen.map((c) => c.context).join(", ")}`);
        loadContexts();
      } catch (err) { dform.querySelector<HTMLElement>(".form-err")!.textContent = String(err); }
      return;
    }
    if (act !== "ok") return;
    e.preventDefault();
    const f = (n: string) => (dform.elements.namedItem(n) as HTMLInputElement).value;
    try {
      const r = await invoke<ImportResult>("k8s_import", { name: f("name") || null, yaml: f("yaml"), path: null });
      dialog.close();
      toast(`Импортировано контекстов: ${r.count}`);
      warnExec(r.exec);
      loadContexts();
    } catch (err) { dform.querySelector<HTMLElement>(".form-err")!.textContent = String(err); }
  });

  let dropOff: UnlistenFn | null = null;
  void getCurrentWebview().onDragDropEvent(async (e) => {
    if (unmounted || root.hidden) return;
    root.classList.toggle("dragover", e.payload.type === "over" || e.payload.type === "enter");
    if (e.payload.type !== "drop") return;
    root.classList.remove("dragover");
    for (const path of e.payload.paths) {
      try {
        const r = await invoke<ImportResult>("k8s_import", { name: null, yaml: null, path });
        toast(`${path.split("/").pop()}: контекстов ${r.count}`);
        warnExec(r.exec);
      } catch (err) { toast(`${path.split("/").pop()}: ${err}`, "err"); }
    }
    loadContexts();
  }).then((u) => {
    if (unmounted) u();
    else dropOff = u;
  });

  // ----- toolbar / timers -----

  const createDialog = root.querySelector<HTMLDialogElement>(".k8s-create-dialog")!;
  const createEditor = createDialog.querySelector<HTMLTextAreaElement>(".k8s-create-editor")!;
  const createError = createDialog.querySelector<HTMLElement>(".k8s-create-error")!;
  $("[data-act=create-yaml]").onclick = () => {
    if (!ctx || isReadonly()) return;
    createDialog.querySelector<HTMLElement>(".k8s-create-target")!.textContent = `${t("Кластер")}: ${ctx.context} · ${t("Namespace")}: ${nsSel.value || ctx.namespace || "default"}`;
    createError.textContent = "";
    createDialog.showModal();
    createEditor.focus();
  };
  createEditor.addEventListener("keydown", (e) => {
    if (e.key === "Tab") { e.preventDefault(); createEditor.setRangeText("  ", createEditor.selectionStart, createEditor.selectionEnd, "end"); }
  });
  createDialog.addEventListener("close", async () => {
    if (createDialog.returnValue !== "apply") return;
    if (!ctx || isReadonly()) return;
    const target = ref(), namespace = nsSel.value || ctx.namespace || "default";
    try {
      const applied = await invoke<string[]>("k8s_create_yaml", { ctx: target, namespace, yaml: createEditor.value });
      toast(`${t("Применено ресурсов")}: ${applied.length}`);
      createEditor.value = "";
      await refresh();
    } catch (e) {
      createError.textContent = String(e);
      createDialog.showModal();
    }
  });
  $("[data-act=refresh]").onclick = () => { startWatch(); loadMetrics(); };
  $("[data-act=clean-pods]").onclick = () => cleanupPods();
  $("[data-act=close-drawer]").onclick = closeDrawer;
  $("[data-act=shell]").onclick = () => ctx && kubectlTab(`⎈ ${ctx.context}${nsSel.value ? "/" + nsSel.value : ""}`, [], nsSel.value || undefined);
  autoCb.checked = store.get("auto") !== "0";
  autoCb.onchange = () => { store.set("auto", autoCb.checked ? "1" : "0"); startWatch(); };

  // Helm has no watch API: poll it; metrics are sampled by metrics-server every ~15 s anyway
  const helmTimer = setInterval(() => {
    if (!root.hidden && autoCb.checked && !document.hidden && kind.source) refresh();
  }, 30000);
  // only while the view is open: an unreachable cluster shouldn't be hammered in the background
  // nodes: every 5 s (live view); pods: every 15 s
  let metricTick = 0;
  const metricsTimer = setInterval(() => { if (!document.hidden && !root.hidden && (kind.id === "nodes" || ++metricTick % 3 === 0)) loadMetrics(); }, 5000);
  life.on(window, "view-shown", (e) => {
    // leaving the view: stop the live watch (it resumes on return), no reconnect loop in the background
    if ((e as CustomEvent).detail !== "k8s") { closeLabelPick(); stopWatch(); return; }
    applyDrawerHeight();
    loadContexts();
    if (ctx && !watchId && !kind.source) startWatch();
    render();
    loadMetrics();
  });

  const unregister = registerProvider(() => {
    const go = () => window.dispatchEvent(new CustomEvent("show-view", { detail: "k8s" }));
    const visible = contexts.filter((c) => !prefs.hidden.includes(ctxKey(c)));
    return [
      ...visible.map((c) => ({ group: "Kubernetes", title: `Контекст: ${c.context}`, hint: c.server, run: () => { go(); selectContext(c); } })),
      ...allKinds().map((k) => ({ group: "Kubernetes", title: `Ресурсы: ${k.label}`, hint: k.crd ? k.group : ctx?.context, run: () => { go(); selectKind(k); } })),
      ...(ctx && !isReadonly() ? [{ group: "Kubernetes", title: `Терминал kubectl: ${ctx.context}`, run: () => $("[data-act=shell]").click() }] : []),
    ];
  });

  life.on(window, "settings-changed", () => loadContexts());

  renderKinds();
  render();
  loadContexts();
  return () => {
    unmounted = true;
    dropOff?.();
    dropOff = null;
    life.dispose();
    clearInterval(helmTimer);
    clearInterval(metricsTimer);
    clearTimeout(filterTimer);
    closeDrawer(); // the open log stream and its terminal go with the section
    stopWatch();
    unregister();
  };
}
