import { describe, expect, it } from "vitest";
import { resourceNameFor } from "./executor.js";
import { normalizeEnv, parseStack, resolveStackEnvironment } from "./stack.js";

const YAML = `
project: shop
usage: commercial
regionHint: ap-northeast
components:
  web:
    layer: frontend
    dist: ./web/dist
    domain: app.example.com
    env:
      PUBLIC_TAG: prod
  api:
    layer: backend
    runtime: node
    branch: main
    env:
      LOG_LEVEL: info
      API_KEY: \${env.API_KEY}
environments:
  staging:
    usage: personal
    regionHint: us-east
    components:
      web:
        domain: staging.example.com
        env:
          PUBLIC_TAG: staging
      api:
        branch: staging
        env:
          LOG_LEVEL: debug
  dev:
    usage: personal
    components:
      web:
        domain: null
`;

describe("environments", () => {
  it("normalizes default/empty env to undefined and rejects unsafe names", () => {
    expect(normalizeEnv(undefined)).toBeUndefined();
    expect(normalizeEnv("")).toBeUndefined();
    expect(normalizeEnv("default")).toBeUndefined();
    expect(normalizeEnv("  Staging ")).toBe("staging");
    expect(normalizeEnv("pr-42")).toBe("pr-42");
    expect(() => normalizeEnv("../etc")).toThrow(/Invalid environment name/);
    expect(() => normalizeEnv("bad/env")).toThrow(/Invalid environment name/);
    expect(() => normalizeEnv("-bad")).toThrow(/Invalid environment name/);
  });

  it("prefixes resource names only for non-default environments", () => {
    expect(resourceNameFor("shop", "api")).toBe("shop-api");
    expect(resourceNameFor("shop", "api", "default")).toBe("shop-api");
    expect(resourceNameFor("shop", "api", "staging")).toBe("shop-staging-api");
    expect(resourceNameFor("shop", "api", "prod")).toBe("shop-prod-api");
  });

  it("applies per-environment usage, regionHint, domain, branch, and env overrides while preserving base keys", () => {
    const base = parseStack(YAML);
    expect(base.usage).toBe("commercial");
    expect(base.components.web).toMatchObject({ domain: "app.example.com", env: { PUBLIC_TAG: "prod" } });
    expect(base.components.api).toMatchObject({ branch: "main", env: { LOG_LEVEL: "info", API_KEY: "${env.API_KEY}" } });

    const staging = resolveStackEnvironment(base, "staging");
    expect(staging.usage).toBe("personal");
    expect(staging.regionHint).toBe("us-east");
    expect(staging.components.web).toMatchObject({ domain: "staging.example.com", env: { PUBLIC_TAG: "staging" } });
    expect(staging.components.api).toMatchObject({ branch: "staging", env: { LOG_LEVEL: "debug", API_KEY: "${env.API_KEY}" } });

    // `domain: null` unsets the inherited custom domain in dev.
    const dev = parseStack(YAML, { env: "dev" });
    expect(dev.usage).toBe("personal");
    expect("domain" in dev.components.web! ? dev.components.web.domain : undefined).toBeUndefined();

    // An env name with no override block in stack.yaml uses the base stack cleanly.
    const qa = parseStack(YAML, { env: "qa" });
    expect(qa.usage).toBe("commercial");
    expect(qa.components.web).toMatchObject({ domain: "app.example.com" });
  });

  it("rejects unknown component overrides, layer changes, and invalid overridden fields", () => {
    expect(() =>
      parseStack(`
project: shop
usage: personal
components:
  api: { layer: backend }
environments:
  staging:
    components:
      ghost: { branch: staging }
`),
    ).toThrow(/unknown component "ghost"/);

    expect(() =>
      parseStack(`
project: shop
usage: personal
components:
  api: { layer: backend }
environments:
  staging:
    components:
      api: { layer: frontend }
`),
    ).toThrow(/cannot change layer/);

    expect(() =>
      parseStack(`
project: shop
usage: personal
components:
  web: { layer: frontend }
environments:
  staging:
    components:
      web: { domain: "https://not-a-hostname" }
`),
    ).toThrow(/Invalid stack\.yaml \(environment "staging"\)/);
  });
});
