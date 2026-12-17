// Renders scripts/og.html to public/og.png (1200×630), the image link previews show. Run: pnpm --dir docs og
import { chromium } from "@playwright/test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
  await page.goto(pathToFileURL(here("./og.html")).href);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: here("../public/og.png") });
  console.log("wrote public/og.png");
} finally {
  await browser.close();
}
