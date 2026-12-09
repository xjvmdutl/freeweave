# @freeweave/mesh

Private wiring for [FreeWeave](https://github.com/xjvmdutl/freeweave) stacks: callers sign each request to an
internal backend, the backend checks it. FreeWeave injects the keys when it deploys; this package uses them.

```ts
import { freeweaveMesh, meshFetch } from "@freeweave/mesh";

app.use(freeweaveMesh());                  // receiver (Express); honoMesh() and withMesh() for Hono and Workers
await meshFetch("http://api/users/42");    // caller: reach a peer by its component name, signed
```

Runs on Node 20+ and Cloudflare Workers (WebCrypto only, no dependencies). Without FreeWeave's env the middleware
lets everything through and `meshFetch` is plain `fetch`, so the app runs locally unchanged.

`spec/mesh-v1.json` holds the signature test vectors every implementation must reproduce.
Design and threat model: https://xjvmdutl.github.io/freeweave/guide/mesh
