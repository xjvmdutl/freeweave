import { describe, expect, it } from "vitest";
import { stackSchema } from "./stack.js";
import { dependencies, deployOrder, resolveEnv, staticOutputs } from "./wiring.js";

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

  it("orders a frontend after what it proxies to, and explains the cycle a proxy back-reference makes", () => {
    expect(
      deployOrder(s({ web: { layer: "frontend", proxy: { "/api": "${api.url}" } }, api: { layer: "backend" } })),
    ).toEqual(["api", "web"]);
    expect(() =>
      deployOrder(
        s({
          web: { layer: "frontend", proxy: { "/api": "${api.url}" } },
          api: { layer: "backend", env: { ALLOWED_ORIGINS: "${web.url}" } },
        }),
      ),
    ).toThrow(/web proxies to a backend.*CORS no longer needs it/);
    expect(() => deployOrder(s({ web: { layer: "frontend", proxy: { "/api": "${ghost.url}" } } }))).toThrow(/web.proxy references unknown/);
    expect(() => deployOrder(s({ web: { layer: "frontend", proxy: { "/api": "${env.X}" } } }))).toThrow(/only reference components/);
  });

  it("only takes path prefixes as proxy keys", () => {
    expect(() => s({ web: { layer: "frontend", proxy: { api: "https://x" } } })).toThrow(/path prefix/);
    expect(() => s({ web: { layer: "frontend", proxy: { "/api/": "https://x" } } })).toThrow(/path prefix/);
    expect(() => s({ web: { layer: "frontend", proxy: { "/__freeweave": "https://x" } } })).toThrow(/reserved/);
  });

  it("lets schedule headers read ${env.NAME} but no component output", () => {
    const tick = (token: string) => ({ layer: "backend", schedules: [{ cron: "0 * * * *", path: "/tick", headers: { "X-Token": token } }] });
    expect(deployOrder(s({ api: tick("${env.TOKEN}") }))).toEqual(["api"]);
    expect(() => deployOrder(s({ api: tick("${db.url}"), db: { layer: "database", engine: "postgres" } }))).toThrow(/schedules headers can only reference/);
    expect(() => s({ api: { layer: "backend", schedules: [{ cron: "every 5 minutes please", path: "/tick" }] } })).toThrow(/five-field cron/);
    expect(() => s({ api: { layer: "backend", schedules: [{ cron: "0 * * * *", path: "tick" }] } })).toThrow(/a path such as/);
  });

  it("treats ${env.NAME} as user input, not a component, and reserves the name", () => {
    expect(deployOrder(s({ api: { layer: "backend", env: { KEY: "${env.API_KEY}" } } }))).toEqual(["api"]);
    expect(() => deployOrder(s({ env: { layer: "backend" } }))).toThrow(/reserved/);
  });
});

describe("resolveEnv", () => {
  it("substitutes outputs", () => {
    expect(resolveEnv({ DB: "postgres://${db.host}/app" }, { db: { host: "h1" } })).toEqual({ DB: "postgres://h1/app" });
  });

  it("fails loudly on missing outputs", () => {
    expect(() => resolveEnv({ DB: "${db.url}" }, {})).toThrow(/not available/);
    expect(() => resolveEnv({ KEY: "${env.API_KEY}" }, { env: {} })).toThrow(/API_KEY is not set: `freeweave secrets set API_KEY`, export it, or put it in a \.env/);
  });
});

describe("custom domains", () => {
  const app = () =>
    s({
      web: { layer: "frontend", domain: "app.example.com", env: { VITE_API_BASE_URL: "${api.domainUrl}" } },
      api: { layer: "backend", domain: "api.example.com", env: { CORS_ORIGINS: "${web.domainUrl},http://localhost:5173" } },
    });

  it("lets a backend list a frontend's domain without waiting for it, so the pair isn't a cycle", () => {
    expect(dependencies(app())).toEqual({ web: ["api"], api: [] });
    expect(deployOrder(app())).toEqual(["api", "web"]);
    expect(staticOutputs(app())).toEqual({ web: { domainUrl: "https://app.example.com" } });
  });

  it("refuses domainUrl of a component without a domain", () => {
    expect(() => deployOrder(s({ web: { layer: "frontend" }, api: { layer: "backend", env: { O: "${web.domainUrl}" } } }))).toThrow(
      /api.env references web.domainUrl, but web has no domain/,
    );
  });

  it("points at domainUrl when a frontend and a backend reference each other's url", () => {
    expect(() =>
      deployOrder(s({ web: { layer: "frontend", env: { API: "${api.url}" } }, api: { layer: "backend", env: { CORS: "${web.url}" } } })),
    ).toThrow(/give web a domain and reference \$\{web.domainUrl\}/);
  });
});
