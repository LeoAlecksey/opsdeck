// Kubernetes dynamic objects use the same shape as the table and CRD readers.
type Obj = Record<string, any>;
const units: Record<string, number> = { m: .001, k: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15, E: 1e18 };
function quantity(value: string) {
  const [, n, suffix] = /^([\d.]+)([a-zA-Z]*)$/.exec(String(value)) ?? [];
  if (!suffix) return Number(n);
  if (/^[KMGTPE]i$/.test(suffix)) return Number(n) * 1024 ** ("KMGTPE".indexOf(suffix[0]) + 1);
  return Number(n) * units[suffix];
}

export function scalingRows(data: Record<string, Obj[]>) {
  const rows: Obj[] = [];
  const hpas = data.HorizontalPodAutoscaler ?? [];
  const byName = new Map(hpas.map(h => [h.metadata.namespace + "/" + h.metadata.name, h]));
  for (const [type, list] of Object.entries(data)) for (const o of list) {
    const { metadata, status = {}, spec = {} } = o;
    const conditions: Obj[] = status.conditions ?? [];
    let usage = "", limited = false;
    const messages: string[] = [];
    const problem = (c: Obj) => messages.push([c.reason, c.message].filter(Boolean).join(" · ") || c.type);
    if (type === "Pod") {
      if (status.phase !== "Pending" || spec.nodeName || metadata.deletionTimestamp) continue;
      const scheduled = conditions.find(c => c.type === "PodScheduled" && c.status !== "True");
      if (scheduled) problem(scheduled);
      else messages.push("Pending");
      usage = spec.nodeSelector?.["karpenter.sh/nodepool"] ?? "";
    } else if (type === "NodePool") {
      const used = status.resources ?? {};
      usage = [...new Set([...Object.keys(spec.limits ?? {}), ...Object.keys(used)])].map(key => {
        const limit = spec.limits?.[key], value = used[key];
        const ratio = quantity(value) / quantity(limit);
        if (ratio >= 1 || (limit != null && quantity(limit) === 0)) limited = true;
        return key + " " + (value ?? "—") + (limit == null ? "" : " / " + limit)
          + (Number.isFinite(ratio) ? " (" + Math.floor(ratio * 100) + "%)" : "");
      }).join(" · ");
    } else if (type === "ScaledObject" || type === "HorizontalPodAutoscaler") {
      const h = type === "ScaledObject" ? byName.get(metadata.namespace + "/" + status.hpaName) : o;
      const current = h?.status?.currentReplicas, max = h?.spec?.maxReplicas ?? spec.maxReplicaCount;
      limited = current != null && max != null && Number(current) >= Number(max);
      usage = (spec.scaleTargetRef?.name ?? "") + " · " + (current ?? "—") + " / " + (max ?? "—");
    } else if (type === "Event") {
      if (o.type !== "Warning" || !["FailedScheduling", "FailedScaleUp", "FailedProvisioning", "FailedRescale"].includes(o.reason)
        && !/karpenter|keda/i.test(o.reportingComponent || o.source?.component || "")) continue;
      usage = o.involvedObject?.name ?? "";
      problem(o);
    }
    for (const c of conditions) {
      if (["Ready", "AbleToScale", "ScalingActive", "Launched", "Registered", "Initialized"].includes(c.type) && c.status !== "True"
        || ["ScalingLimited", "Fallback", "Paused"].includes(c.type) && c.status === "True") problem(c);
    }
    const ready = conditions.some(c => ["Ready", "ScalingActive"].includes(c.type) && c.status === "True");
    rows.push({ metadata: { ...metadata, name: type + "/" + metadata.name }, usage, limited,
      message: messages.join(" · "), ready, rank: messages.length ? 0 : limited ? 1 : 2 });
  }
  return rows;
}
