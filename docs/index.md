---
layout: home
hero:
  name: FreeWeave
  text: One stack across free tiers, within the rules.
  tagline: Register one API key per provider. FreeWeave reads live usage, places your frontend, backend, database and storage on the best free plan, deploys them, wires them together, and warns you before a limit runs out.
  image:
    src: /logo.svg
    alt: FreeWeave
  actions:
    - theme: brand
      text: Get started
      link: /guide/getting-started
    - theme: alt
      text: How compliance works
      link: /guide/compliance
    - theme: alt
      text: GitHub
      link: https://github.com/xjvmdutl/freeweave
features:
  - icon: ⚖️
    title: Terms enforced in code
    details: One account per provider, a commercial filter, no ping-pong within 30 days, manual moves where terms forbid working around limits. None of it can be turned off.
  - icon: 📊
    title: Live placement
    details: Hard filters first (layer, engine, terms, quota), then a score of headroom, latency, colocation and reliability. Same input, same plan.
  - icon: 🔗
    title: Deploy and wire
    details: "up creates D1, R2, Workers, Neon and Supabase databases and static frontends in dependency order, and passes URLs and connection strings along. Secrets stay in the OS keychain."
  - icon: 🔭
    title: Watch, then move
    details: "watch forecasts when a quota will run out. relocate moves a component, Postgres data included, with your approval and a rollback."
---

<div class="fw-section">

## Try it in 30 seconds

See it first with no account, key or card: a sample app's plan, usage warnings and dashboard on made-up data.

```bash
npx freeweave demo
```

Then your own app. Planning needs no account; deploying for real needs one free Neon API key, no card.

```bash
npx freeweave init --accept-tos   # stack.yaml: one database (or drafted from your code)
npx freeweave plan                # where each component goes, and why
npx freeweave keys add neon       # key → OS keychain
npx freeweave up                  # creates the database
```

## Thirteen providers, one `stack.yaml`

<p class="fw-lede">Each adapter page lists the free-tier limits, the terms FreeWeave enforces and how to make a token.</p>

<div class="fw-providers">
  <a class="fw-provider" href="/adapters/cloudflare"><strong>Cloudflare</strong><span>Workers · D1 · R2 · Queues</span></a>
  <a class="fw-provider" href="/adapters/vercel"><strong>Vercel</strong><span>Frontend</span></a>
  <a class="fw-provider" href="/adapters/netlify"><strong>Netlify</strong><span>Frontend</span></a>
  <a class="fw-provider" href="/adapters/render"><strong>Render</strong><span>Backend (Docker, Node.js, Python)</span></a>
  <a class="fw-provider" href="/adapters/cloudrun"><strong>Google Cloud Run</strong><span>Backend (Docker)</span></a>
  <a class="fw-provider" href="/adapters/neon"><strong>Neon</strong><span>Postgres</span></a>
  <a class="fw-provider" href="/adapters/supabase"><strong>Supabase</strong><span>Postgres</span></a>
  <a class="fw-provider" href="/adapters/tidb"><strong>TiDB Cloud</strong><span>MySQL</span></a>
  <a class="fw-provider" href="/adapters/turso"><strong>Turso</strong><span>SQLite</span></a>
  <a class="fw-provider" href="/adapters/atlas"><strong>MongoDB Atlas</strong><span>MongoDB</span></a>
  <a class="fw-provider" href="/adapters/upstash"><strong>Upstash</strong><span>Redis · QStash</span></a>
  <a class="fw-provider" href="/adapters/b2"><strong>Backblaze B2</strong><span>Object storage</span></a>
  <a class="fw-provider" href="/adapters/grafana"><strong>Grafana Cloud</strong><span>Observability</span></a>
</div>

## See the whole stack

<p class="fw-lede"><code>freeweave graph</code> and <code>freeweave dashboard</code> show where each component runs, how it is wired and how much of each free tier is left.</p>

<img class="fw-shot" src="./stack-graph.png" alt="Stack graph: a frontend on Cloudflare, an API on Render and a database on Neon, joined by cross-cloud links, with free-tier usage gauges per provider" loading="lazy">

## Private wiring across clouds

<p class="fw-lede">Mark a backend <code>ingress: internal</code> and only the components wired to it in <code>stack.yaml</code> can call it: every call is signed per link, anything else gets 401.</p>

<img class="fw-shot" src="./mesh-demo.gif" alt="freeweave up on Cloudflare: both links into the internal api verified; a direct curl gets 401, the same call through the web proxy arrives signed" loading="lazy">

<div class="fw-cta">

**Free and MIT-licensed. No hosted service, no paid tier.** It runs on your machine or in CI, with your own provider accounts.

[Get started →](/guide/getting-started) · [FAQ](/guide/faq) · [Compared with Coolify and Dokploy](/guide/comparison) · [Star on GitHub](https://github.com/xjvmdutl/freeweave)

</div>

</div>
