import { describe, expect, it } from "vitest";
import { editStackYaml } from "./stack-edit.js";

const TEXT = `# My app
project: demo   # resource names start with this
usage: personal
components:
  # the API
  api:
    layer: backend
    runtime: node-edge
    env:
      DATABASE_URL: \${db.url}   # wired
  db:
    layer: database
    engine: postgres
`;

describe("editStackYaml", () => {
  it("changes only the keys it is given and keeps the comments", () => {
    const { text, stack } = editStackYaml(TEXT, [
      { path: ["components", "files"], value: { layer: "storage", expectedSizeGB: 1 } },
      { path: ["components", "api", "env", "FILES"], value: "${files.bucket}" },
      { path: ["regionHint"], value: "ap-northeast" },
    ]);
    expect(text).toContain("# My app");
    expect(text).toContain("# resource names start with this");
    expect(text).toContain("# the API");
    expect(text).toContain("# wired");
    expect(stack.components.files).toMatchObject({ layer: "storage", expectedSizeGB: 1 });
    expect(stack.components.api!.env).toEqual({ DATABASE_URL: "${db.url}", FILES: "${files.bucket}" });
    expect(stack.regionHint).toBe("ap-northeast");
  });

  it("deletes keys, and an env map left empty with them", () => {
    const { text, stack } = editStackYaml(TEXT, [{ path: ["components", "api", "env", "DATABASE_URL"] }]);
    expect(text).not.toContain("env:");
    expect(stack.components.api!.env).toEqual({});
  });

  it("rejects a change the schema refuses, with the schema's words", () => {
    expect(() => editStackYaml(TEXT, [{ path: ["components", "db", "engine"] }])).toThrow("components.db.engine: required (string)");
    expect(() => editStackYaml(TEXT, [{ path: ["usage"], value: "business" }])).toThrow(/usage/);
  });

  it("rejects wiring that plan would refuse: unknown components and cycles", () => {
    expect(() => editStackYaml(TEXT, [{ path: ["components", "db"] }])).toThrow('api.env references unknown component "db"');
    expect(() => editStackYaml(TEXT, [{ path: ["components", "db", "env", "X"], value: "${api.url}" }])).toThrow(/Dependency cycle/);
  });

  it("refuses text that is not YAML", () => {
    expect(() => editStackYaml("project: [", [{ path: ["usage"], value: "personal" }])).toThrow(/not valid YAML/);
  });
});
