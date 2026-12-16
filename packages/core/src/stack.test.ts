import { describe, expect, it } from "vitest";
import { parseStack } from "./stack.js";

const errors = (yaml: string) => {
  try {
    parseStack(yaml);
    return "";
  } catch (e) {
    return (e as Error).message;
  }
};

describe("parseStack", () => {
  it("fills in nested policy and mesh defaults", () => {
    const stack = parseStack("project: a\nusage: personal\npolicy: {weights: {headroom: 1}}\ncomponents: {db: {layer: database, engine: postgres}}");
    expect(stack.policy).toEqual({ warnAt: 0.8, autoRelocate: "none", weights: { headroom: 1, latency: 0.25, colocation: 0.25, reliability: 0.1 } });
    expect(stack.mesh).toEqual({ mode: "report" });
  });

  it("says what is wrong in words a stack.yaml author can act on", () => {
    expect(errors("usage: personal\ncomponents: {db: {layer: database}}")).toBe("Invalid stack.yaml:\n  - project: required (string)\n  - components.db.engine: required (string)");
    expect(errors("project: a\nusage: personal\ncomponents: {w: {layer: frontend, proxy: {api: x}}}")).toContain("components.w.proxy.api: a path prefix such as /api");
  });

  it("refuses component names that collide with Object.prototype keys", () => {
    for (const name of ["constructor", "toString", "hasOwnProperty"]) {
      expect(errors(`project: a\nusage: personal\ncomponents: {${name}: {layer: database, engine: postgres}}`)).toContain(`components.${name}: "${name}" is a reserved name`);
    }
    expect(errors("project: a\nusage: personal\ncomponents: {construct: {layer: database, engine: postgres}}")).toBe("");
  });

  it("takes a backend's start time and each schedule's run time for the free-tier estimates", () => {
    const stack = parseStack(
      "project: a\nusage: personal\ncomponents: {api: {layer: backend, runtime: docker, expectedStartSeconds: 66, schedules: [{cron: '*/5 * * * *', path: /tick, expectedSeconds: 2}]}}",
    );
    const api = stack.components.api!;
    expect(api.layer === "backend" && [api.expectedStartSeconds, api.schedules[0]!.expectedSeconds]).toEqual([66, 2]);
    expect(errors("project: a\nusage: personal\ncomponents: {api: {layer: backend, schedules: [{cron: '* * * * *', path: /t, expectedSeconds: 0}]}}")).toContain(
      "components.api.schedules.0.expectedSeconds",
    );
  });

  it("takes a custom domain on frontends and backends, as a lower-case hostname used once", () => {
    const stack = parseStack("project: a\nusage: personal\ncomponents: {web: {layer: frontend, domain: App.Example.com}}");
    expect(stack.components.web).toMatchObject({ domain: "app.example.com" });
    expect(errors("project: a\nusage: personal\ncomponents: {web: {layer: frontend, domain: https://app.example.com}}")).toContain(
      "components.web.domain: a hostname such as app.example.com",
    );
    expect(errors("project: a\nusage: personal\ncomponents: {web: {layer: frontend, domain: localhost}}")).toContain("components.web.domain");
    expect(errors("project: a\nusage: personal\ncomponents: {web: {layer: frontend, domain: '*.example.com'}}")).toContain("components.web.domain");
    expect(
      errors("project: a\nusage: personal\ncomponents: {web: {layer: frontend, domain: a.example.com}, api: {layer: backend, domain: A.example.com}}"),
    ).toContain("components.api.domain: a.example.com is already the domain of web");
  });

  it("accepts a prebuilt Docker image on a docker backend and rejects invalid references or other runtimes", () => {
    const stack = parseStack(
      "project: a\nusage: personal\ncomponents: {web: {layer: backend, runtime: docker, image: ghcr.io/org/app:1.2.3}}",
    );
    expect(stack.components.web).toMatchObject({ runtime: "docker", image: "ghcr.io/org/app:1.2.3" });
    expect(errors("project: a\nusage: personal\ncomponents: {web: {layer: backend, runtime: node, image: nginx:latest}}")).toContain(
      "components.web.image: image requires runtime: docker",
    );
    expect(errors("project: a\nusage: personal\ncomponents: {web: {layer: backend, runtime: docker, image: 'nginx latest'}}")).toContain(
      "components.web.image",
    );
    expect(errors("project: a\nusage: personal\ncomponents: {web: {layer: backend, runtime: docker, image: 'foo/../bar'}}")).toContain(
      "components.web.image",
    );
  });
});
