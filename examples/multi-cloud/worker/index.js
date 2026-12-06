// FreeWeave multi-cloud demo Worker. From stack.yaml:
//   env.DB           → Hyperdrive config in front of the Neon database (component "db")
//   env.DATABASE_URL → the same database's connection string (secret), used if Hyperdrive is off
//   env.APP_NAME     → plain-text env
import postgres from "postgres";

// The web component is served from Vercel, another origin, so allow it (demo: any origin).
const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, OPTIONS" };

const json = (body, status = 200) =>
  new Response(JSON.stringify(body, null, 2), { status, headers: { "content-type": "application/json", ...CORS } });

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });

    const via = env.DB?.connectionString ? "hyperdrive" : "direct";
    const sql = postgres(env.DB?.connectionString ?? env.DATABASE_URL, { max: 1, fetch_types: false, prepare: via === "direct" });
    try {
      await sql`CREATE TABLE IF NOT EXISTS visits (id serial PRIMARY KEY, at timestamptz NOT NULL DEFAULT now())`;

      if (url.pathname === "/") {
        // Hyperdrive caches plain reads for up to a minute; now() makes this one uncacheable so a new visit shows at once.
        const [{ count }] = await sql`SELECT count(*)::int AS count, now() AS at FROM visits`;
        return json({ app: env.APP_NAME, database: "neon", via, visits: count, try: ["POST /visit"] });
      }
      if (url.pathname === "/visit" && request.method === "POST") {
        // One write statement, so Hyperdrive never answers it from cache. Its snapshot predates the insert, hence + 1.
        const [{ count }] = await sql`WITH added AS (INSERT INTO visits DEFAULT VALUES RETURNING id) SELECT count(*)::int + 1 AS count FROM visits`;
        return json({ visits: count, via });
      }
      return json({ error: "not found" }, 404);
    } catch (e) {
      return json({ error: e.message, via }, 500);
    } finally {
      ctx.waitUntil(sql.end());
    }
  },
};
