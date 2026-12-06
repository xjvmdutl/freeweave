# stack.yaml

`stack.yaml` describes what your app is made of. It says nothing about providers: placement is the planner's job.

```yaml
project: my-app
usage: personal          # personal | commercial
regionHint: ap-northeast

components:
  web:
    layer: frontend
    dist: ./apps/web/dist
    spa: true
    env:
      VITE_API_URL: ${api.url}
  api:
    layer: backend
    runtime: node-edge
    main: ./apps/api/src/index.ts
    env:
      DATABASE_URL: ${db.url}
  db:
    layer: database
    engine: postgres
    expectedSizeMB: 200
  files:
    layer: storage
    expectedSizeGB: 1

policy:
  warnAt: 0.8
  autoRelocate: none
```

## Top level

| Field | Meaning |
| --- | --- |
| `project` | Name used for every resource: `<project>-<component>` |
| `usage` | `commercial` excludes free plans that are non-commercial or whose terms are unreviewed |
| `regionHint` | Where most users are, e.g. `ap-northeast`, `us-east`, `eu-central` |
| `policy.warnAt` | Share of a limit at which `status` and `watch` warn (default `0.8`) |
| `policy.autoRelocate` | `none` (default) or `stateless` |
| `policy.weights` | Planner weights: `headroom`, `latency`, `colocation`, `reliability` |

## Components

Every component has a `layer`, optional `env`, an optional `pin` (force a provider) and optional `expectedUsage`
(quota key → amount, e.g. `workerRequests: 20000`).

| Layer | Fields |
| --- | --- |
| `frontend` | `dist` (static build folder), `spa` (serve `index.html` for unknown paths), `proxy` (see below), `framework` (informational) |
| `backend` | `runtime` (`node-edge`, `node` or `docker`), `main` (entry, TS or JS), `bundle` (default `true`: esbuild), `hyperdrive` (default `true`); for `docker`: `repo` (https Git URL the provider builds from), `branch`, `path` (directory in the repo), `dockerfile` (default `./Dockerfile`) |
| `database` | `engine` (`postgres`, `sqlite` or `redis`), `expectedSizeMB` |
| `storage` | `expectedSizeGB` |

## Wiring with `${component.output}`

An `env` value can reference another component's output, e.g. `${db.url}` or `${api.url}`. Components deploy in
dependency order, and references are resolved just before each deploy. Which outputs exist is listed on each
[adapter page](/adapters/). Secret outputs (connection strings, passwords) come from the keychain and are passed as
secrets; a frontend that would receive one is refused, because a frontend's env is public
(`/__freeweave/env.json` next to its files).

## One origin with `proxy`

When the frontend and the backend live on different clouds, the browser sees two sites. Cookies the backend sets
are then third-party, and Safari (and Chrome with third-party cookies off) drops them: a login appears to work, but
the next request isn't signed in. `proxy` makes the frontend forward a path to the backend, so the browser only
ever talks to the frontend's origin:

```yaml
web:
  layer: frontend
  dist: ./frontend/dist
  proxy:
    /api: ${api.url}   # /api/me → ${api.url}/api/me
```

The path is forwarded unchanged with the method, headers, body and cookies; the response, `Set-Cookie` included,
comes back as is. Call the API with relative URLs (`fetch("/api/me")`), and the backend needs no CORS for the
frontend. Cloudflare runs it in the frontend's Worker, Vercel as rewrites in a generated `vercel.json`.

The backend then shouldn't reference `${web.url}` (that would be a cycle); write the frontend's URL as a literal if it
still needs one, for links in emails, say.

## Your own secrets with `${env.NAME}`

Values only you have, such as an API key or a JWT secret, don't belong in stack.yaml. Write `${env.NAME}` instead:
`up` reads `NAME` from the environment it runs in, or from a `.env` next to stack.yaml (the environment wins), and passes
it as a secret. Keep `.env` out of git. A frontend that would receive one is refused, like any other secret.

```yaml
api:
  layer: backend
  env:
    JWT_SECRET: ${env.JWT_SECRET}
```

`env` is therefore not a valid component name.
