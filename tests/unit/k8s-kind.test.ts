import { describe, expect, it } from "vitest";
import { storedKindId } from "../../src/modules/k8s-kind";

describe("kubernetes kind persistence", () => {
  const builtins = [{ id: "pods" }, { id: "deployments" }];

  it("stores a built-in kind selected in the list", () => {
    expect(storedKindId({ id: "deployments" }, builtins)).toBe("deployments");
  });

  it("does not store cluster-defined kinds or unknown ids", () => {
    expect(storedKindId({ id: "crd:example.com/v1/widgets/Widget/true", crd: true }, builtins)).toBeNull();
    expect(storedKindId({ id: "crd:external-secrets.io/v1/externalsecrets/ExternalSecret/true", crd: true }, builtins)).toBeNull();
    expect(storedKindId({ id: "missing" }, builtins)).toBeNull();
  });
});
