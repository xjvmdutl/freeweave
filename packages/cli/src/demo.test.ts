import { describe, expect, it } from "vitest";
import { builtInAdapters } from "./adapters.js";
import { demoAdapters, demoCommand } from "./demo.js";

const now = () => new Date("2026-12-21T00:00:00Z");

describe("freeweave demo", () => {
  it("prints a placed plan and made-up usage without a dashboard", async () => {
    const out: string[] = [];
    const code = await demoCommand(["--no-dashboard"], { adapters: builtInAdapters, log: (s) => out.push(s), now });
    const text = out.join("\n");
    expect(code).toBe(0);
    expect(text).toMatch(/db\s+database\s+neon/);
    expect(text).toMatch(/api\s+backend\s+render/);
    expect(text).toMatch(/web\s+frontend\s+netlify/);
    expect(text).not.toContain("could not be placed");
    expect(text).toContain("82% !");
  });

  it("never deploys or deletes, and keeps real limits", async () => {
    const adapters = demoAdapters(builtInAdapters, now);
    const neon = adapters.find((a) => a.meta.id === "neon")!;
    expect(neon.meta).toBe(builtInAdapters.find((a) => a.meta.id === "neon")!.meta);
    expect(neon.implemented.deploy).toEqual([]);
    await expect(neon.deploy({} as never, {} as never)).rejects.toThrow(/demo/);
    await expect(neon.destroy({} as never, {} as never)).rejects.toThrow(/demo/);
    expect(await neon.verify({ provider: "neon", token: "x" })).toMatchObject({ accountId: "demo-neon" });
  });

  it("serves the dashboard with the demo flag", async () => {
    const out: string[] = [];
    let url = "";
    let stop!: () => void;
    const until = new Promise<void>((r) => (stop = r));
    const run = demoCommand(["--port", "0"], {
      adapters: builtInAdapters,
      log: (s) => out.push(s),
      now,
      until,
      open: (u) => {
        url = u;
        void fetch(new URL(`/api/stack`, u), { headers: { "x-freeweave-token": new URL(u).searchParams.get("token")! } })
          .then((r) => r.json())
          .then((v) => {
            out.push(`STACK ${JSON.stringify({ demo: (v as { demo?: boolean }).demo })}`);
            stop();
          }, stop);
      },
    });
    expect(await run).toBe(0);
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?token=/);
    expect(out.join("\n")).toContain('STACK {"demo":true}');
  });
});
