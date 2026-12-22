import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { capturingRunner, createMcpServer, type RunCommand } from "./mcp.js";

async function connect(run: RunCommand) {
  const server = createMcpServer(run, "test");
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "t", version: "0" });
  await client.connect(b);
  return client;
}

const textOf = (r: unknown) => ((r as { content: { text: string }[] }).content[0]!.text);

describe("freeweave mcp", () => {
  const calls: string[][] = [];
  afterEach(() => (calls.length = 0));

  it("lists the tools with read-only hints where they change nothing", async () => {
    const client = await connect(async () => 0);
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(Object.keys(byName).sort()).toEqual([
      "freeweave_detect",
      "freeweave_doctor",
      "freeweave_down",
      "freeweave_graph",
      "freeweave_health",
      "freeweave_keys_setup",
      "freeweave_logs",
      "freeweave_plan",
      "freeweave_relocate",
      "freeweave_status",
      "freeweave_up",
    ]);
    expect(byName.freeweave_plan!.annotations?.readOnlyHint).toBe(true);
    expect(byName.freeweave_logs!.annotations?.readOnlyHint).toBe(true);
    expect(byName.freeweave_health!.annotations?.readOnlyHint).toBe(true);
    expect(byName.freeweave_graph!.annotations?.readOnlyHint).toBe(true);
    expect(byName.freeweave_keys_setup!.annotations?.readOnlyHint).toBe(true);
    expect(byName.freeweave_keys_setup!.annotations?.openWorldHint).toBe(false);
    expect(byName.freeweave_up!.annotations?.readOnlyHint).toBe(false);
    expect(byName.freeweave_down!.annotations?.destructiveHint).toBe(true);
  });

  it("maps arguments to CLI flags and returns the printed output", async () => {
    const client = await connect(async (argv) => {
      calls.push(argv);
      console.log("Plan for my-app");
      return 2;
    });
    const r = await client.callTool({ name: "freeweave_plan", arguments: { file: "s.yaml", live: true, providers: ["neon", "vercel"], verbose: true } });
    expect(calls).toEqual([["plan", "-f", "s.yaml", "--live", "--providers", "neon,vercel", "-v"]]);
    expect(textOf(r)).toBe("Plan for my-app");
    expect(r.isError).toBeFalsy(); // 2 = something unplaced, still a valid plan
  });

  it("previews up without confirm and deploys only with it", async () => {
    const client = await connect(async (argv) => {
      calls.push(argv);
      if (argv.includes("--yes")) {
        console.log("Deployed 2 component(s).");
        return 0;
      }
      console.log("db  neon  create");
      console.error("Not interactive: re-run with --yes to deploy.");
      return 1;
    });
    const preview = await client.callTool({ name: "freeweave_up", arguments: {} });
    expect(calls.at(-1)).toEqual(["up"]);
    expect(preview.isError).toBeFalsy();
    expect(textOf(preview)).toMatch(/db {2}neon {2}create\n\nPreview only — nothing was created/);
    expect(textOf(preview)).not.toMatch(/re-run with --yes/);

    const done = await client.callTool({ name: "freeweave_up", arguments: { confirm: true, offline: true } });
    expect(calls.at(-1)).toEqual(["up", "--offline", "--yes"]);
    expect(textOf(done)).toBe("Deployed 2 component(s).");
  });

  it("returns provider key setup steps without touching tokens", async () => {
    const client = await connect(async (argv) => {
      calls.push(argv);
      if (argv[2] === "nope") {
        console.error('Unknown provider "nope".');
        return 1;
      }
      console.log("Cloud Run: setup script");
      return 0;
    });
    const ok = await client.callTool({ name: "freeweave_keys_setup", arguments: { provider: "cloudrun", project: "p1", keyless: true } });
    expect(calls.at(-1)).toEqual(["keys", "add", "cloudrun", "--setup", "--project", "p1", "--keyless"]);
    expect(ok.isError).toBeFalsy();
    expect(textOf(ok)).toBe("Cloud Run: setup script");

    const bad = await client.callTool({ name: "freeweave_keys_setup", arguments: { provider: "nope" } });
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toMatch(/Unknown provider/);
  });

  it("reports a failing command as a tool error", async () => {
    const client = await connect(async () => {
      throw new Error("stack.yaml: components.api.main is missing");
    });
    const r = await client.callTool({ name: "freeweave_status", arguments: { warnAt: 0.5 } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/main is missing/);
  });

  it("maps logs, health, graph, relocate, and keep-data down tools", async () => {
    const client = await connect(async (argv) => {
      calls.push(argv);
      if (argv[0] === "down" && !argv.includes("--yes")) {
        console.log("api  render  srv-1  code");
        console.error("Not interactive: re-run with --yes.");
        return 1;
      }
      console.log(`ok:${argv.join(" ")}`);
      return 0;
    });

    await client.callTool({ name: "freeweave_logs", arguments: { component: "api", since: "30m", level: "error", limit: 20 } });
    expect(calls.at(-1)).toEqual(["logs", "api", "--since", "30m", "--limit", "20", "--level", "error"]);

    await client.callTool({ name: "freeweave_health", arguments: { probe: false } });
    expect(calls.at(-1)).toEqual(["health", "--no-probe"]);

    await client.callTool({ name: "freeweave_graph", arguments: { live: true } });
    expect(calls.at(-1)).toEqual(["graph", "--format", "mermaid", "--live"]);

    const relPreview = await client.callTool({ name: "freeweave_relocate", arguments: { component: "api", to: "cloudrun", action: "apply" } });
    expect(calls.at(-1)).toEqual(["relocate", "api", "--to", "cloudrun"]);
    expect(textOf(relPreview)).toContain("Preview only");

    await client.callTool({ name: "freeweave_relocate", arguments: { component: "api", to: "cloudrun", action: "apply", confirm: true } });
    expect(calls.at(-1)).toEqual(["relocate", "api", "--to", "cloudrun", "--apply", "--yes"]);

    const downPreview = await client.callTool({ name: "freeweave_down", arguments: { components: ["api"] } });
    expect(calls.at(-1)).toEqual(["down", "api", "--keep-data"]);
    expect(downPreview.isError).toBeFalsy();
    expect(textOf(downPreview)).toContain("Preview only");

    await client.callTool({ name: "freeweave_down", arguments: { components: ["api"], confirm: true } });
    expect(calls.at(-1)).toEqual(["down", "api", "--keep-data", "--yes"]);
  });
});

describe("capturingRunner", () => {
  it("keeps commands off the real console and runs them one at a time", async () => {
    const real = console.log;
    const order: string[] = [];
    const exec = capturingRunner(async (argv) => {
      order.push(`start ${argv[0]}`);
      await new Promise((r) => setTimeout(r, 5));
      console.log(argv[0]);
      order.push(`end ${argv[0]}`);
      return 0;
    });
    const [a, b] = await Promise.all([exec(["a"]), exec(["b"])]);
    expect([a.output, b.output]).toEqual(["a", "b"]);
    expect(order).toEqual(["start a", "end a", "start b", "end b"]);
    expect(console.log).toBe(real);
  });
});
