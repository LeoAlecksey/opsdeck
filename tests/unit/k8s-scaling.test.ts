import { expect, test } from "vitest";
import { scalingRows } from "../../src/modules/k8s-scaling";

test("NodePool compares capacity and limits in compatible units", () => {
  const [pool] = scalingRows({ NodePool: [{ metadata: { name: "default" },
    spec: { limits: { cpu: "2", memory: "2Gi" } }, status: { resources: { cpu: "2000m", memory: "512Mi" } } }] });
  expect(pool.limited).toBe(true);
  expect(pool.usage).toContain("100%");
  expect(pool.usage).toContain("25%");
});

test("KEDA uses its namespace's HPA and excludes assigned Pending pods", () => {
  const rows = scalingRows({
    Pod: [{ metadata: { name: "pulling" }, spec: { nodeName: "worker" }, status: { phase: "Pending" } }],
    ScaledObject: [{ metadata: { name: "queue", namespace: "a" }, status: { hpaName: "auto" } }],
    HorizontalPodAutoscaler: ["a", "b"].map(namespace => ({ metadata: { name: "auto", namespace },
      spec: { maxReplicas: 10 }, status: { currentReplicas: namespace === "a" ? 10 : 1 } })),
  });
  expect(rows).toHaveLength(3);
  expect(rows[0].limited).toBe(true);
  expect(rows[2].limited).toBe(false);
});
