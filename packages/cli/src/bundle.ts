import { resolve } from "node:path";
import type { BundleOptions } from "@freeweave/core";

/**
 * Generate a self-contained Worker wrapper module that imports the user's entrypoint,
 * re-exports all named exports (such as Durable Object classes), and enforces incoming
 * X-FreeWeave-Mesh v1 verification and/or signs outgoing peer fetches automatically.
 *
 * Uses only WebCrypto & standard Fetch APIs (zero node:* imports).
 */
function meshWrapperSource(entryAbs: string, mesh: { receiver: boolean; caller: boolean }): string {
  const importPath = JSON.stringify(entryAbs);
  const lines: string[] = [
    `import * as __fwUser from ${importPath};`,
    `export * from ${importPath};`,
    `const __fwHeader = "x-freeweave-mesh";`,
    `const __fwProbe = "/__freeweave/mesh";`,
    `const __fwEnc = new TextEncoder();`,
    `const __fwNameRe = /^[A-Za-z0-9_-]+$/;`,
    `const __fwHeaderRe = /^[a-z0-9-]+$/;`,
    `const __fwB64Re = /^[A-Za-z0-9_-]+$/;`,
    `const __fwKeyCache = new Map();`,
    `function __fwNormHost(h) {`,
    `  const s = h.trim().toLowerCase();`,
    `  if (s.endsWith(":443")) return s.slice(0, -4);`,
    `  if (s.endsWith(":80")) return s.slice(0, -3);`,
    `  return s;`,
    `}`,
    `function __fwToB64Url(bytes) {`,
    `  let bin = "";`,
    `  for (const b of bytes) bin += String.fromCharCode(b);`,
    `  let out = btoa(bin).replace(/\\+/g, "-").replace(/\\//g, "_");`,
    `  while (out.endsWith("=")) out = out.slice(0, -1);`,
    `  return out;`,
    `}`,
    `function __fwFromB64Url(s) {`,
    `  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);`,
    `  const bin = atob(b64);`,
    `  return Uint8Array.from(bin, (c) => c.charCodeAt(0));`,
    `}`,
    `function __fwHmacKey(raw) {`,
    `  let k = __fwKeyCache.get(raw);`,
    `  if (!k) {`,
    `    k = crypto.subtle.importKey("raw", __fwFromB64Url(raw), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);`,
    `    __fwKeyCache.set(raw, k);`,
    `  }`,
    `  return k;`,
    `}`,
  ];

  if (mesh.receiver) {
    lines.push(
      `function __fwParseHeader(val) {`,
      `  if (!val) return null;`,
      `  const [ver, ...parts] = val.split(";");`,
      `  if (ver !== "v1") return null;`,
      `  const f = new Map();`,
      `  for (const p of parts) {`,
      `    const i = p.indexOf("=");`,
      `    if (i <= 0) return null;`,
      `    const k = p.slice(0, i);`,
      `    if (f.has(k)) return null;`,
      `    f.set(k, p.slice(i + 1));`,
      `  }`,
      `  const caller = f.get("caller"), ts = f.get("ts"), sig = f.get("sig"), h = f.get("h");`,
      `  if (!caller || !__fwNameRe.test(caller) || !ts || !/^\\d{1,12}$/.test(ts) || !sig || !__fwB64Re.test(sig)) return null;`,
      `  const headers = h === undefined ? [] : h.split(",");`,
      `  if (headers.some((n) => !__fwHeaderRe.test(n))) return null;`,
      `  for (const k of f.keys()) if (!["caller", "ts", "sig", "h"].includes(k)) return null;`,
      `  return { caller, ts: Number(ts), headers, sig: __fwFromB64Url(sig) };`,
      `}`,
      `function __fwIsPublic(path, list) {`,
      `  return list.some((p) => (p.endsWith("/*") ? path.startsWith(p.slice(0, -1)) : path === p));`,
      `}`,
      `async function __fwMeshGuard(request, env) {`,
      `  const rawMode = typeof env?.FREEWEAVE_MESH_MODE === "string" ? env.FREEWEAVE_MESH_MODE : "";`,
      `  if (!rawMode) return null;`,
      `  const mode = rawMode === "report" ? "report" : "enforce";`,
      `  let keys = {}, publicPaths = [];`,
      `  try {`,
      `    const pk = JSON.parse(env.FREEWEAVE_MESH_KEYS || "");`,
      `    if (pk && typeof pk === "object" && Object.values(pk).every((l) => Array.isArray(l) && l.every((x) => typeof x === "string"))) keys = pk;`,
      `  } catch {}`,
      `  try {`,
      `    const pp = JSON.parse(env.FREEWEAVE_MESH_PUBLIC_PATHS || "");`,
      `    if (Array.isArray(pp) && pp.every((x) => typeof x === "string")) publicPaths = pp;`,
      `  } catch {}`,
      `  const url = new URL(request.url);`,
      `  const target = url.pathname + url.search;`,
      `  const path = new URL(target, "http://x").pathname;`,
      `  const isProbe = path === __fwProbe;`,
      `  if (!isProbe && __fwIsPublic(path, publicPaths)) return null;`,
      `  const rawH = request.headers.get(__fwHeader);`,
      `  const parsed = __fwParseHeader(rawH);`,
      `  let verified = false;`,
      `  let reason = rawH ? "malformed signature" : "no signature";`,
      `  if (parsed) {`,
      `    const now = Math.floor(Date.now() / 1000);`,
      `    if (Math.abs(now - parsed.ts) > 60) {`,
      `      reason = "stale signature";`,
      `    } else {`,
      `      const list = keys[parsed.caller];`,
      `      if (!list || !list.length) {`,
      `        reason = "unknown caller " + parsed.caller;`,
      `      } else {`,
      `        const canon = ["v1", parsed.caller, String(parsed.ts), request.method.toUpperCase(), __fwNormHost(url.host), target, ...parsed.headers.map((n) => request.headers.get(n) || "")].join("\\n");`,
      `        const data = __fwEnc.encode(canon);`,
      `        for (const k of list) {`,
      `          try { if (await crypto.subtle.verify("HMAC", await __fwHmacKey(k), parsed.sig, data)) { verified = true; break; } } catch {}`,
      `        }`,
      `        if (!verified) reason = "bad signature from " + parsed.caller;`,
      `      }`,
      `    }`,
      `  }`,
      `  if (verified) return isProbe ? new Response(null, { status: 204 }) : null;`,
      `  if (mode === "enforce") return new Response("unauthorized", { status: 401, headers: { "content-type": "text/plain" } });`,
      `  if (isProbe) return new Response("report", { status: 200, headers: { "content-type": "text/plain" } });`,
      `  console.warn("freeweave-mesh: " + reason + ": " + request.method.toUpperCase() + " " + path + " (report mode, let through)");`,
      `  return null;`,
      `}`,
    );
  }

  if (mesh.caller) {
    lines.push(
      `let __fwCurrentEnv = null;`,
      `let __fwOrigFetch = null;`,
      `function __fwResolvePeer(cfg, url) {`,
      `  const named = Object.keys(cfg.peers).filter((n) => n.toLowerCase() === url.hostname);`,
      `  const name = named.includes(url.hostname) ? url.hostname : named.length === 1 ? named[0] : undefined;`,
      `  const byName = name === undefined ? undefined : cfg.peers[name];`,
      `  if (name !== undefined && byName && !url.hostname.includes(".") && !url.port) {`,
      `    return { name, url: new URL(url.pathname + url.search, new URL(byName.url).origin), key: byName.key };`,
      `  }`,
      `  for (const [k, p] of Object.entries(cfg.peers)) {`,
      `    if (new URL(p.url).origin === url.origin) return { name: k, url, key: p.key };`,
      `  }`,
      `  return null;`,
      `}`,
      `function __fwInstallMeshFetch(env) {`,
      `  __fwCurrentEnv = env;`,
      `  if (__fwOrigFetch) return;`,
      `  __fwOrigFetch = globalThis.fetch.bind(globalThis);`,
      `  globalThis.fetch = async (input, init) => {`,
      `    const req = new Request(input, init);`,
      `    const cur = __fwCurrentEnv;`,
      `    const raw = cur && typeof cur.FREEWEAVE_MESH === "string" ? cur.FREEWEAVE_MESH : "";`,
      `    if (!raw) return __fwOrigFetch(req);`,
      `    let cfg = null;`,
      `    try { cfg = JSON.parse(raw); } catch {}`,
      `    if (!cfg || typeof cfg.caller !== "string" || !cfg.peers || typeof cfg.peers !== "object") return __fwOrigFetch(req);`,
      `    const peer = __fwResolvePeer(cfg, new URL(req.url));`,
      `    if (!peer) return __fwOrigFetch(req);`,
      `    const target = peer.url.href === req.url ? req : new Request(peer.url, req);`,
      `    const to = new URL(target.url);`,
      `    const ts = Math.floor(Date.now() / 1000);`,
      `    const canon = ["v1", cfg.caller, String(ts), target.method.toUpperCase(), __fwNormHost(to.host), to.pathname + to.search].join("\\n");`,
      `    const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await __fwHmacKey(peer.key), __fwEnc.encode(canon)));`,
      `    const headers = new Headers(target.headers);`,
      `    headers.set(__fwHeader, "v1;caller=" + cfg.caller + ";ts=" + ts + ";sig=" + __fwToB64Url(sig));`,
      `    const signed = new Request(target, { headers });`,
      `    const bName = peer.name.toUpperCase().replace(/[^A-Z0-9]/g, "_");`,
      `    const svc = cur[bName];`,
      `    return svc && typeof svc === "object" && typeof svc.fetch === "function" ? svc.fetch(signed) : __fwOrigFetch(signed);`,
      `  };`,
      `}`,
    );
  }

  lines.push(
    `const __fwOrig = __fwUser.default;`,
    `const __fwWrapped = __fwOrig && typeof __fwOrig === "object" ? {`,
    `  ...__fwOrig,`,
    `  ...(typeof __fwOrig.fetch === "function" ? {`,
    `    async fetch(request, env, ctx) {`,
    ...(mesh.caller ? [`      __fwInstallMeshFetch(env);`] : []),
    ...(mesh.receiver ? [`      const __fwBlocked = await __fwMeshGuard(request, env);`, `      if (__fwBlocked) return __fwBlocked;`] : []),
    `      return __fwOrig.fetch(request, env, ctx);`,
    `    },`,
    `  } : {}),`,
    ...(mesh.caller
      ? [
          `  ...(typeof __fwOrig.queue === "function" ? { async queue(batch, env, ctx) { __fwInstallMeshFetch(env); return __fwOrig.queue(batch, env, ctx); } } : {}),`,
          `  ...(typeof __fwOrig.scheduled === "function" ? { async scheduled(ctrl, env, ctx) { __fwInstallMeshFetch(env); return __fwOrig.scheduled(ctrl, env, ctx); } } : {}),`,
        ]
      : []),
    `} : __fwOrig;`,
    `export default __fwWrapped;`,
  );

  return lines.join("\n") + "\n";
}

/**
 * Bundle a Worker entry and its imports into one ES module, the way edge
 * runtimes expect: browser/worker export conditions, node:* left as imports
 * (served by the runtime's Node.js compatibility layer).
 *
 * When `opts.mesh` requests receiver and/or caller wrapping, wraps the Worker
 * entrypoint automatically while preserving named exports (e.g. Durable Object classes).
 */
export async function bundleWorker(
  baseDir: string,
  entry: string,
  opts?: BundleOptions,
): Promise<{ code: Uint8Array; nodeBuiltins: boolean }> {
  const { build } = await import("esbuild");
  const entryAbs = resolve(baseDir, entry);
  const wrap = opts?.mesh && (opts.mesh.receiver || opts.mesh.caller) ? opts.mesh : null;
  const result = await build({
    ...(wrap
      ? {
          stdin: {
            contents: meshWrapperSource(entryAbs, wrap),
            resolveDir: baseDir,
            sourcefile: "__freeweave_mesh_entry__.js",
            loader: "js",
          },
        }
      : { entryPoints: [entryAbs] }),
    absWorkingDir: baseDir,
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    conditions: ["workerd", "worker", "browser"],
    mainFields: ["browser", "module", "main"],
    external: ["node:*", "cloudflare:*"],
    minifySyntax: true,
    metafile: true,
    logLevel: "silent",
  });
  const out = result.outputFiles[0];
  if (!out) throw new Error(`esbuild produced no output for ${entry}`);
  const nodeBuiltins = Object.values(result.metafile.inputs).some((i) => i.imports.some((imp) => imp.path.startsWith("node:") && imp.external));
  return { code: out.contents, nodeBuiltins };
}
