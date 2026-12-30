import { expect, test } from "vitest";
import { accessRows } from "../../src/modules/k8s-rbac";

test("RoleBinding grants access only in its namespace", () => {
  const rows = accessRows([{ metadata: { name: "editors", namespace: "team" }, roleRef: { kind: "Role", name: "editor" },
    subjects: [{ kind: "User", name: "alice" }, { kind: "ServiceAccount", name: "bot", namespace: "ci" }] }], [],
  [{ metadata: { name: "editor", namespace: "team" }, rules: [{ verbs: ["get", "list"], resources: ["pods"] }] }]);
  expect(rows.map(r => [r.metadata.name, r.scope, r.rights])).toEqual([
    ["alice", "team", "get, list core/pods"], ["ci/bot", "team", "get, list core/pods"],
  ]);
});

test("ClusterRoleBinding grants cluster scope", () => {
  const [row] = accessRows([], [{ metadata: { name: "readers" }, roleRef: { kind: "ClusterRole", name: "view" },
    subjects: [{ kind: "Group", name: "developers" }] }], [],
  [{ metadata: { name: "view" }, rules: [{ verbs: ["watch"], resources: ["deployments"], apiGroups: ["apps"] }] }]);
  expect(row).toMatchObject({ subjectKind: "Group", scope: "Весь кластер", rights: "watch apps/deployments" });
});
