import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { parseStack } from "../packages/core/dist/index.js";
import { loadState } from "../packages/cli/dist/state.js";
import { userSecretKey } from "../packages/cli/dist/userenv.js";
import { LITERAL_KEY, startDashboard, trackErrors } from "./harness.js";

test.describe("freeweave dashboard E2E", () => {
  test("rejects unauthenticated requests and renders canvas, chips, and tabs with zero errors", async ({ page }) => {
    const h = await startDashboard({ deployed: true });
    try {
      const unauth = await page.request.get(`${h.baseUrl}/`);
      expect(unauth.status()).toBe(401);

      const errors = trackErrors(page);
      await page.goto(h.url);

      await expect(page.locator("#project")).toHaveText("e2e-demo");
      await expect(page.locator('[data-select="api"]')).toBeVisible();
      await expect(page.locator('[data-select="db"]')).toBeVisible();
      await expect(page.locator("#chips")).toContainText("2 running");
      await expect(page.locator("#chips")).toContainText("Spend: $0");

      // Secret values must never appear in the rendered page DOM.
      const html = await page.content();
      for (const secret of ["hunter2", "old-secret-value", "pg-env-token", "edge-env-token", LITERAL_KEY]) {
        expect(html).not.toContain(secret);
      }

      expect(errors).toEqual([]);
    } finally {
      await h.close();
    }
  });

  test("Checks → Connect… registers and removes a cloud provider key without leaking the token", async ({ page }) => {
    const h = await startDashboard({ accounts: {} });
    try {
      const errors = trackErrors(page, [400, 409]);
      await page.goto(h.url);

      // Open Checks tab and click Connect… on the unregistered PG provider.
      await page.locator('[data-tab="checks"]').click();
      await expect(page.locator("#panel")).toContainText("Register pg: the plan puts components there");
      await page.locator('[data-connect="pg"]').click();

      // Automatically switched to Secrets tab with PG selected and setup steps visible.
      await expect(page.locator('[data-tab="secrets"]')).toHaveClass(/on/);
      await expect(page.locator("#kprov")).toHaveValue("pg");
      await expect(page.locator("#panel")).toContainText("Open PG console");
      await expect(page.locator('a[href="https://xjvmdutl.github.io/freeweave/adapters/pg"]')).toBeVisible();

      // Bad token fails with redacted error and clears input.
      const badTok = "bad-secret-tok-999";
      await page.locator("#ktok").fill(badTok);
      await page.locator("#ksave").click();
      await expect(page.locator("#toast")).toContainText("[redacted]");
      await expect(page.locator("#ktok")).toHaveValue("");
      expect(await page.content()).not.toContain(badTok);

      // Valid token verifies, saves to keychain, updates state and table.
      const goodTok = "good-secret-tok-123";
      await page.locator("#ktok").fill(goodTok);
      await page.locator("#ksave").click();
      await expect(page.locator("#toast")).toContainText("Connected pg (acct-pg)");
      await expect(page.locator("#panel")).toContainText("✓ acct-pg");
      expect(await h.store.get("pg")).toBe(goodTok);
      expect(loadState(h.cwd).accounts.pg).toBe("acct-pg");
      expect(await page.content()).not.toContain(goodTok);

      // One-account-per-provider compliance rule refuses a second account.
      const secondTok = "second-secret-tok-456";
      await page.locator("#ktok").fill(secondTok);
      await page.locator("#ksave").click();
      await expect(page.locator("#toast")).toContainText("Refused:");
      expect(await page.content()).not.toContain(secondTok);

      // Remove clears provider from UI, state, and keychain.
      await page.locator('[data-krm="pg"]').click();
      await expect(page.locator("#toast")).toContainText("Removed pg.");
      expect(await h.store.get("pg")).toBeNull();
      expect(loadState(h.cwd).accounts.pg).toBeUndefined();

      expect(errors).toEqual([]);
    } finally {
      await h.close();
    }
  });

  test("saves app secrets, adds a frontend block and cron schedule, and preserves stack.yaml comments", async ({ page }) => {
    const h = await startDashboard();
    try {
      const errors = trackErrors(page);
      await page.goto(h.url);

      // Save an app secret in Secrets tab.
      await page.locator('[data-tab="secrets"]').click();
      await page.locator("#sname").fill("MY_API_KEY");
      await page.locator("#svalue").fill("super-secret-app-value");
      await page.locator("#sset").click();
      await expect(page.locator("#toast")).toContainText("Saved MY_API_KEY in the keychain");
      await expect(page.locator("#svalue")).toHaveValue("");
      expect(await h.store.get(userSecretKey("e2e-demo", "MY_API_KEY"))).toBe("super-secret-app-value");
      expect(await page.content()).not.toContain("super-secret-app-value");

      // Add a frontend block via Add tab.
      await page.locator('[data-tab="add"]').click();
      await page.locator("#addkind").selectOption("frontend");
      await page.locator("#addname").fill("web");
      await page.locator('#addform input[name="dist"]').fill("./web/dist");
      await page.locator('#addform input[name="spa"]').check();
      await page.locator('#addform button[type="submit"]').click();

      // Canvas now renders the new `web` node and stack.yaml kept the original comment.
      await expect(page.locator('[data-select="web"]')).toBeVisible();
      const rawYaml = readFileSync(join(h.cwd, "stack.yaml"), "utf8");
      expect(rawYaml).toContain("# Hand-written comment should survive dashboard edits");
      const parsed = parseStack(rawYaml);
      expect(parsed.components.web).toMatchObject({ layer: "frontend", dist: "./web/dist", spa: true });

      // Add a scheduled call (cron) on `api`.
      await page.locator('[data-tab="add"]').click();
      await page.locator("#addkind").selectOption("cron");
      await page.locator('#cronform input[name="path"]').fill("/internal/tick");
      await page.locator('#cronform button[type="submit"]').click();

      await expect(page.locator('[data-select="api"]')).toContainText("1 cron");
      expect(parseStack(readFileSync(join(h.cwd, "stack.yaml"), "utf8")).components.api).toMatchObject({
        schedules: [{ cron: "*/5 * * * *", path: "/internal/tick", method: "POST" }],
      });

      expect(errors).toEqual([]);
    } finally {
      await h.close();
    }
  });

  test("Placement, Health (live URL probe), Usage, and Deploy SSE log streaming work end-to-end", async ({ page }) => {
    const h = await startDashboard({ deployed: true });
    try {
      const errors = trackErrors(page);
      await page.goto(h.url);

      // Placement tab shows deploy order and score breakdown.
      await page.locator('[data-tab="plan"]').click();
      await expect(page.locator("#panel")).toContainText("Deploy order: db → api");
      await expect(page.locator("#panel")).toContainText("headroom");

      // Health tab probes the deployed URL and renders HTTP 200 + latency.
      await page.locator('[data-tab="health"]').click();
      await expect(page.locator("#panel")).toContainText("api");
      await page.locator('[data-probe="api"]').click();
      await expect(page.locator("#panel")).toContainText("✓ HTTP 200 in");

      // Usage tab renders quota bars and warning count badge.
      await page.locator('[data-tab="usage"]').click();
      await expect(page.locator("#panel")).toContainText("425 / 500");
      await expect(page.locator("#panel")).toContainText("85%");

      // Deploy flow: open modal, confirm, verify SSE streamed log and secret scrubbing.
      await page.locator("#deploy").click();
      await expect(page.locator("#dlg")).toBeVisible();
      await page.locator("#dlg [data-ok]").click();

      await expect(page.locator('[data-tab="deploy"]')).toHaveClass(/on/);
      await expect(page.locator("#log")).toContainText("✓ db: created on pg");
      await expect(page.locator("#log")).toContainText("✓ api: deployed on edge");
      await expect(page.locator("#toast")).toContainText("deploy finished.");
      const logText = await page.locator("#log").textContent();
      expect(logText).not.toContain("hunter2");

      expect(errors).toEqual([]);
    } finally {
      await h.close();
    }
  });

  test("a deploy that fails instantly leaves the page idle, not stuck on \"deploy…\"", async ({ page }) => {
    const h = await startDashboard({
      deployed: true,
      up: async (_argv, deps) => {
        deps.error?.("boom: quota exceeded");
        throw new Error("provider exploded");
      },
    });
    try {
      const errors = trackErrors(page);
      await page.goto(h.url);
      await page.locator("#deploy").click();
      await page.locator("#dlg [data-ok]").click();
      await expect(page.locator("#toast")).toContainText("deploy stopped with errors");
      await expect(page.locator("#log")).toContainText("✗ provider exploded");
      await expect(page.locator("#busy")).toHaveText("");
      await expect(page.locator("#deploy")).toBeEnabled();
      expect(errors).toEqual([]);
    } finally {
      await h.close();
    }
  });

  test("Object.prototype names like constructor are refused as component names", async ({ page }) => {
    const h = await startDashboard();
    try {
      const errors = trackErrors(page, [400]);
      await page.goto(h.url);
      const before = readFileSync(join(h.cwd, "stack.yaml"), "utf8");
      await page.locator('[data-tab="add"]').click();
      await page.locator("#addkind").selectOption("frontend");
      await page.locator("#addname").fill("constructor");
      await page.locator('#addform input[name="dist"]').fill("./web/dist");
      await page.locator('#addform button[type="submit"]').click();
      await expect(page.locator("#toast")).toContainText('"constructor" is a reserved name');
      expect(readFileSync(join(h.cwd, "stack.yaml"), "utf8")).toBe(before);
      expect(errors).toEqual([]);
    } finally {
      await h.close();
    }
  });
});
