// Tells IndexNow search engines (Bing, which ChatGPT search uses, plus Naver, Yandex, Seznam) that the docs
// changed, so they recrawl within hours instead of weeks. Run after a deploy: node docs/scripts/indexnow.mjs
// The key is public by design: IndexNow checks it is served at keyLocation, which proves we own the site.
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const site = "https://xjvmdutl.github.io/freeweave/";
const pub = fileURLToPath(new URL("../public/", import.meta.url));
const keyFile = readdirSync(pub).find((f) => /^[0-9a-f]{32}\.txt$/.test(f));
if (!keyFile) throw new Error("no IndexNow key file in docs/public");
const key = keyFile.slice(0, -4);

const sitemap = await (await fetch(`${site}sitemap.xml`)).text();
const urlList = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
if (!urlList.length) throw new Error("sitemap.xml has no URLs");

const res = await fetch("https://api.indexnow.org/indexnow", {
  method: "POST",
  headers: { "content-type": "application/json; charset=utf-8" },
  body: JSON.stringify({ host: new URL(site).host, key, keyLocation: `${site}${keyFile}`, urlList }),
});
// 200 and 202 both mean accepted; anything else is logged but doesn't fail the deploy.
console.log(`IndexNow: ${res.status} for ${urlList.length} URLs ${await res.text()}`);
