import { describe, expect, it } from "vitest";
import { collectLabels, findLabels, pickedValues, toggleLabel } from "../../src/modules/labelpick";

const obj = (labels?: Record<string, string>) => ({ metadata: { labels } });

describe("labels of the objects on screen", () => {
  it("counts keys and values, most common first", () => {
    const groups = collectLabels([
      obj({ app: "api", env: "prod" }),
      obj({ app: "api", env: "stage" }),
      obj({ app: "worker" }),
      obj(),
    ]);
    expect(groups.map((g) => [g.key, g.count])).toEqual([["app", 3], ["env", 2]]);
    expect(groups[0].values).toEqual([{ value: "api", count: 2 }, { value: "worker", count: 1 }]);
  });

  it("an empty label value is still a value, and goes last", () => {
    const [g] = collectLabels([obj({ "node-role.kubernetes.io/worker": "" }), obj({ "node-role.kubernetes.io/worker": "pool" })]);
    expect(g.values).toEqual([{ value: "pool", count: 1 }, { value: "", count: 1 }]);
  });
});

describe("label picker and selectors", () => {
  it("shows the values the selector already picked", () => {
    expect(pickedValues("app=api", "app")).toEqual(["api"]);
    expect(pickedValues("app in (api, worker), env=prod", "app")).toEqual(["api", "worker"]);
    expect(pickedValues("app!=api", "app")).toEqual([]);
    expect(pickedValues("half-typed = , app=api", "app")).toEqual(["api"]);
  });

  it("adds and removes one value", () => {
    expect(toggleLabel("", "app", "api")).toBe("app=api");
    expect(toggleLabel("app=api", "app", "api")).toBe("");
    expect(toggleLabel("env=prod", "app", "api")).toBe("env=prod, app=api");
  });

  it("two values of one key become in (…), the last removal is eq again", () => {
    expect(toggleLabel("app=api", "app", "worker")).toBe("app in (api, worker)");
    expect(toggleLabel("app in (api, worker)", "app", "api")).toBe("app=worker");
    expect(toggleLabel("app in (api, worker)", "app", "api")).not.toContain("in ()");
  });

  it("other terms stay as typed, the terms of the same key are replaced", () => {
    expect(toggleLabel("!canary, app=api, env in (prod, stage)", "app", "worker")).toBe("!canary, app in (api, worker), env in (prod, stage)");
    expect(toggleLabel("=broken, app=api", "app", "worker")).toBe("=broken, app in (api, worker)");
    expect(toggleLabel("app!=api, env=prod", "app", "worker")).toBe("app=worker, env=prod");
  });

  it("searches keys and values", () => {
    const groups = collectLabels([obj({ app: "api" }), obj({ app: "worker" }), obj({ env: "prod" })]);
    expect(findLabels(groups, "app").map((g) => g.key)).toEqual(["app"]);
    expect(findLabels(groups, "prod")).toEqual([{ key: "env", count: 1, values: [{ value: "prod", count: 1 }] }]);
    expect(findLabels(groups, "nothing")).toEqual([]);
  });
});
