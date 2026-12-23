import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { signatureHeader, verifyRequest } from "@freeweave/mesh";
import { describe, expect, it } from "vitest";
import { bundleWorker } from "./bundle.js";

describe("bundleWorker", () => {
  it("bundles a TypeScript entry and its relative imports into one ES module", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fw-bundle-"));
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src", "greet.ts"), "export const greet = (n: string): string => `hi ${n}`;\n");
    writeFileSync(
      join(dir, "src", "index.ts"),
      'import { greet } from "./greet";\nexport default { fetch(): Response { return new Response(greet("edge")); } };\n',
    );
    const { code, nodeBuiltins } = await bundleWorker(dir, "./src/index.ts");
    const js = new TextDecoder().decode(code);
    expect(js).toContain("hi ${");
    expect(js).toMatch(/export\s*\{[^}]*as default/);
    expect(js).not.toMatch(/from\s*["']\.\/greet["']/);
    expect(js).not.toContain(": string");
    expect(nodeBuiltins).toBe(false);
  });

  it("leaves node:* imports to the runtime and reports them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fw-bundle-"));
    writeFileSync(join(dir, "w.js"), 'import { Buffer } from "node:buffer";\nexport default { fetch() { return new Response(Buffer.from("x").toString("base64")); } };\n');
    const { code, nodeBuiltins } = await bundleWorker(dir, "w.js");
    expect(new TextDecoder().decode(code)).toMatch(/from\s*["']node:buffer["']/);
    expect(nodeBuiltins).toBe(true);
  });

  it("keeps a Durable Object class exported next to default, and cloudflare:workers as an import", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fw-bundle-"));
    mkdirSync(join(dir, "src"));
    writeFileSync(
      join(dir, "src", "room.ts"),
      'import { DurableObject } from "cloudflare:workers";\nexport class ChatRoom extends DurableObject { async fetch(): Promise<Response> { return new Response("room"); } }\n',
    );
    writeFileSync(
      join(dir, "src", "index.ts"),
      'export { ChatRoom } from "./room";\nexport default { fetch(req: Request, env: any): Promise<Response> { return env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName("a")).fetch(req); } };\n',
    );
    const { code, nodeBuiltins } = await bundleWorker(dir, "./src/index.ts");
    const js = new TextDecoder().decode(code);
    expect(js).toMatch(/from\s*["']cloudflare:workers["']/);
    expect(js).toMatch(/export\s*\{[^}]*\bChatRoom\b[^}]*\}/);
    expect(js).toMatch(/export\s*\{[^}]*as default/);
    expect(nodeBuiltins).toBe(false);
  });

  it("wraps a Worker automatically as a mesh receiver while preserving named exports", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fw-bundle-mesh-rx-"));
    writeFileSync(
      join(dir, "index.ts"),
      `export class Room { id = "r1"; }\nlet hits = 0;\nexport default { fetch(req: Request): Response { hits++; return new Response("ok:" + hits + ":" + new URL(req.url).pathname); } };\n`,
    );
    const { code, nodeBuiltins } = await bundleWorker(dir, "./index.ts", { mesh: { receiver: true, caller: false } });
    expect(nodeBuiltins).toBe(false);
    const outPath = join(dir, "bundled.mjs");
    writeFileSync(outPath, code);
    const mod = (await import(pathToFileURL(outPath).href)) as {
      Room: new () => { id: string };
      default: { fetch(req: Request, env: Record<string, string>, ctx: unknown): Promise<Response> };
    };
    expect(new mod.Room().id).toBe("r1");

    const key = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc";
    const env = {
      FREEWEAVE_MESH_MODE: "enforce",
      FREEWEAVE_MESH_KEYS: JSON.stringify({ web: [key] }),
      FREEWEAVE_MESH_PUBLIC_PATHS: JSON.stringify(["/health"]),
    };

    // Unsigned blocked before user code runs
    expect((await mod.default.fetch(new Request("https://api.example/orders"), env, {})).status).toBe(401);
    // Traversal blocked
    expect((await mod.default.fetch(new Request("https://api.example/health/../admin"), env, {})).status).toBe(401);
    // Public path allowed
    const pub = await mod.default.fetch(new Request("https://api.example/health"), env, {});
    expect(pub.status).toBe(200);
    expect(await pub.text()).toBe("ok:1:/health");
    // Probe handled by wrapper
    expect((await mod.default.fetch(new Request("https://api.example/__freeweave/mesh"), env, {})).status).toBe(401);
    const ts = Math.floor(Date.now() / 1000);
    const probeSig = await signatureHeader(key, { caller: "web", ts, method: "GET", host: "api.example", target: "/__freeweave/mesh", headers: [] });
    expect(
      (await mod.default.fetch(new Request("https://api.example/__freeweave/mesh", { headers: { "x-freeweave-mesh": probeSig } }), env, {})).status,
    ).toBe(204);
    // Signed request passes to user code
    const sig = await signatureHeader(key, { caller: "web", ts, method: "POST", host: "api.example", target: "/orders?x=1", headers: [] });
    const ok = await mod.default.fetch(new Request("https://api.example/orders?x=1", { method: "POST", headers: { "x-freeweave-mesh": sig } }), env, {});
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("ok:2:/orders");
  });

  it("wraps a Worker automatically as a mesh caller, signing peer fetches and using service bindings", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fw-bundle-mesh-tx-"));
    writeFileSync(
      join(dir, "worker.ts"),
      `export default { async fetch(): Promise<Response> { return fetch("http://api/items?a=1", { method: "POST", body: "hi" }); } };\n`,
    );
    const { code, nodeBuiltins } = await bundleWorker(dir, "./worker.ts", { mesh: { receiver: false, caller: true } });
    expect(nodeBuiltins).toBe(false);
    const outPath = join(dir, "bundled-caller.mjs");
    writeFileSync(outPath, code);
    const mod = (await import(pathToFileURL(outPath).href)) as {
      default: { fetch(req: Request, env: Record<string, unknown>, ctx: unknown): Promise<Response> };
    };

    const key = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc";
    const captured: Request[] = [];
    const origFetch = globalThis.fetch;
    try {
      const env = {
        FREEWEAVE_MESH: JSON.stringify({ caller: "worker", peers: { api: { url: "https://api.example", key } } }),
        API: {
          fetch: async (r: Request) => {
            captured.push(r);
            return new Response("via-service");
          },
        },
      };
      const res = await mod.default.fetch(new Request("https://worker.example/run"), env, {});
      expect(await res.text()).toBe("via-service");
      expect(captured).toHaveLength(1);
      expect(captured[0]!.url).toBe("https://api.example/items?a=1");
      const verdict = await verifyRequest(
        { mode: "enforce", keys: { worker: [key] }, publicPaths: [], now: Date.now },
        { method: "POST", host: "api.example", target: "/items?a=1", header: (n) => captured[0]!.headers.get(n) },
      );
      expect(verdict).toEqual({ kind: "signed", caller: "worker" });
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
