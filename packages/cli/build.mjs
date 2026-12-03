// Bundle the CLI and every @freeweave/* workspace package into one file for npm.
// Only @napi-rs/keyring stays external: it ships native binaries per platform.
import { build } from "esbuild";
import { readFileSync } from "node:fs";

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));

await build({
  entryPoints: ["src/index.ts"],
  outfile: "bundle/freeweave.js",
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  external: Object.keys(pkg.dependencies ?? {}),
  define: { __FREEWEAVE_VERSION__: JSON.stringify(pkg.version) },
  // Some bundled CommonJS deps call require(); give ESM output a working one.
  banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
  legalComments: "none",
  logLevel: "info",
});
