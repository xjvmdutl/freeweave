import { describe, expect, it } from "vitest";
import { edge, hobby } from "./fixtures.test-helpers.js";
import { capabilityCheck, plan } from "./planner.js";
import { planRelocation } from "./relocate.js";
import { parseStack } from "./stack.js";
import type { AdapterMeta } from "./types.js";

// A backend with durableObjects runs only where the adapter says it can host them.
const doEdge: AdapterMeta = { ...edge, durableObjects: true };
const stack = parseStack(`
project: trip
usage: personal
policy:
  autoRelocate: stateless
components:
  chat:
    layer: backend
    runtime: node-edge
    durableObjects:
      - { binding: CHAT_ROOM, className: ChatRoom }
`);

describe("durableObjects placement", () => {
  it("rejects providers that can't host Durable Objects", () => {
    const spec = stack.components.chat!;
    expect(capabilityCheck(hobby, spec)).toBe("no Durable Objects");
    expect(capabilityCheck(doEdge, spec)).toBeNull();
    const res = plan({ stack, adapters: [doEdge, hobby], registered: new Set(["edge", "hobby"]) });
    const p = res.placements.find((x) => x.component === "chat")!;
    expect(p.provider).toBe("edge");
    expect(p.rejected).toContainEqual({ provider: "hobby", reason: "no Durable Objects" });
    // Their stored data stays where it is, so watch never moves it on its own.
    expect(p.autoRelocatable).toBe(false);
  });

  it("blocks relocating a backend with Durable Objects", () => {
    const other: AdapterMeta = { ...doEdge, id: "edge2", displayName: "Edge Two" };
    const p = planRelocation({
      stack,
      component: "chat",
      to: "edge2",
      adapters: [doEdge, other].map((meta) => ({ meta, implemented: { verify: true, quota: true, deploy: meta.layers } })),
      registered: new Set(["edge", "edge2"]),
      resources: { chat: { provider: "edge", layer: "backend", resourceId: "trip-chat", outputs: {}, at: "2026-12-01T00:00:00Z" } },
      now: new Date("2026-12-12T00:00:00Z"),
    });
    expect(p.ok).toBe(false);
    expect(p.blockers).toContainEqual({ guard: "data", reason: "moving Durable Objects is not supported: their stored data stays behind" });
  });
});
