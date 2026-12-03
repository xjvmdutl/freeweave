import { describe, expect, it } from "vitest";
import { stackSchema } from "./stack.js";
import { deployOrder, resolveEnv } from "./wiring.js";

const s = (components: Record<string, unknown>) =>
  stackSchema.parse({ project: "p", usage: "personal", components });

describe("deployOrder", () => {
  it("orders dependencies first", () => {
    const order = deployOrder(
      s({
        web: { layer: "frontend", env: { API: "${api.url}" } },
        api: { layer: "backend", env: { DB: "${db.url}", FILES: "${files.endpoint}" } },
        db: { layer: "database", engine: "postgres" },
        files: { layer: "storage" },
      }),
    );
    expect(order.indexOf("db")).toBeLessThan(order.indexOf("api"));
    expect(order.indexOf("files")).toBeLessThan(order.indexOf("api"));
    expect(order.indexOf("api")).toBeLessThan(order.indexOf("web"));
  });

  it("rejects cycles and unknown references", () => {
    expect(() =>
      deployOrder(
        s({
          a: { layer: "backend", env: { X: "${b.url}" } },
          b: { layer: "backend", env: { Y: "${a.url}" } },
        }),
      ),
    ).toThrow(/cycle/);
    expect(() => deployOrder(s({ a: { layer: "backend", env: { X: "${ghost.url}" } } }))).toThrow(/unknown/);
  });
});

describe("resolveEnv", () => {
  it("substitutes outputs", () => {
    expect(resolveEnv({ DB: "postgres://${db.host}/app" }, { db: { host: "h1" } })).toEqual({ DB: "postgres://h1/app" });
  });

  it("fails loudly on missing outputs", () => {
    expect(() => resolveEnv({ DB: "${db.url}" }, {})).toThrow(/not available/);
  });
});
