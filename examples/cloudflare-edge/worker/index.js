// FreeWeave edge demo Worker. Bindings come from stack.yaml:
//   env.DB    → D1 database (component "db")
//   env.FILES → R2 bucket   (component "files")
//   env.APP_NAME, env.DB_NAME, env.FILES_ENDPOINT → plain-text env

const json = (body, status = 200) =>
  new Response(JSON.stringify(body, null, 2), { status, headers: { "content-type": "application/json" } });

async function ensureSchema(db) {
  await db.prepare("CREATE TABLE IF NOT EXISTS visits (id INTEGER PRIMARY KEY, at TEXT NOT NULL)").run();
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/") {
      await ensureSchema(env.DB);
      const { count } = await env.DB.prepare("SELECT COUNT(*) AS count FROM visits").first();
      return json({ app: env.APP_NAME, database: env.DB_NAME, visits: count, try: ["POST /visit", "PUT /files/<key>", "GET /files/<key>"] });
    }

    if (url.pathname === "/visit" && request.method === "POST") {
      await ensureSchema(env.DB);
      await env.DB.prepare("INSERT INTO visits (at) VALUES (?)").bind(new Date().toISOString()).run();
      const { count } = await env.DB.prepare("SELECT COUNT(*) AS count FROM visits").first();
      return json({ visits: count });
    }

    if (url.pathname.startsWith("/files/")) {
      const key = decodeURIComponent(url.pathname.slice("/files/".length));
      if (!key) return json({ error: "missing key" }, 400);
      if (request.method === "PUT") {
        await env.FILES.put(key, request.body);
        return json({ stored: key });
      }
      if (request.method === "GET") {
        const object = await env.FILES.get(key);
        return object ? new Response(object.body) : json({ error: "not found" }, 404);
      }
    }

    return json({ error: "not found" }, 404);
  },
};
