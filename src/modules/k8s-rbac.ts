export type Binding = {
  metadata: { name: string; namespace?: string };
  roleRef?: { kind?: string; name?: string };
  subjects?: { kind?: string; name?: string; namespace?: string }[];
};
export type Role = { metadata: { name: string; namespace?: string }; rules?: { verbs?: string[]; resources?: string[]; apiGroups?: string[]; resourceNames?: string[]; nonResourceURLs?: string[] }[] };

export type AccessRow = {
  metadata: { name: string; namespace?: string };
  subjectKind: string;
  scope: string;
  role: string;
  binding: string;
  rights: string;
};

export function accessRows(namespaced: Binding[], cluster: Binding[], roles: Role[] = [], clusterRoles: Role[] = []): AccessRow[] {
  const rows: AccessRow[] = [];
  const roleMap = new Map(roles.map(r => [`${r.metadata.namespace || "default"}/${r.metadata.name}`, r]));
  const clusterRoleMap = new Map(clusterRoles.map(r => [r.metadata.name, r]));
  for (const [bindings, global] of [[namespaced, false], [cluster, true]] as const) {
    for (const b of bindings) {
      for (const subject of b.subjects ?? []) {
        if (!subject.name || !subject.kind) continue;
        const identity = subject.kind === "ServiceAccount"
          ? `${subject.namespace || b.metadata.namespace || "default"}/${subject.name}` : subject.name;
        const role = b.roleRef?.kind === "ClusterRole" ? clusterRoleMap.get(b.roleRef.name || "")
          : roleMap.get(`${b.metadata.namespace || "default"}/${b.roleRef?.name || ""}`);
        rows.push({
          metadata: { name: identity, namespace: global ? undefined : b.metadata.namespace },
          subjectKind: subject.kind,
          scope: global ? "Весь кластер" : b.metadata.namespace || "default",
          role: `${b.roleRef?.kind || "Role"}/${b.roleRef?.name || "?"}`,
          binding: `${global ? "ClusterRoleBinding" : "RoleBinding"}/${b.metadata.name}`,
          rights: role?.rules?.map(r => `${(r.verbs || []).join(", ")} ${r.nonResourceURLs?.length ? r.nonResourceURLs.join(",") : `${(r.apiGroups || []).filter(Boolean).join(",") || "core"}/${(r.resources || []).join(",")}`}${r.resourceNames?.length ? ` [${r.resourceNames.join(",")}]` : ""}`).join("; ") || "—",
        });
      }
    }
  }
  return rows.sort((a, b) => a.metadata.name.localeCompare(b.metadata.name) || a.scope.localeCompare(b.scope));
}
