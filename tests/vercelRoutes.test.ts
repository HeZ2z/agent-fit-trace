import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

/**
 * Vercel routing guards for the API Functions.
 *
 * The Hobby plan caps a deployment at 12 Functions; the data routes are
 * rewritten to the shared router Function.
 */
const API_DIR = fileURLToPath(new URL("../api", import.meta.url));
const VERCEL_CONFIG = fileURLToPath(new URL("../vercel.json", import.meta.url));

function collectFunctionFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...collectFunctionFiles(path));
    else if (entry.name.endsWith(".mjs")) found.push(path);
  }
  return found;
}

test("vercel api Functions stay within the Hobby plan limit", () => {
  const files = collectFunctionFiles(API_DIR);
  assert.ok(files.length <= 6, `found ${files.length} API Functions; preserve room under the Hobby limit`);
});

test("data API paths are rewritten to the shared Function", () => {
  const config = JSON.parse(readFileSync(VERCEL_CONFIG, "utf8")) as {
    rewrites: Array<{ source: string; destination: string }>;
  };
  for (const path of ["workouts", "analysis", "public-config", "plans/drafts", "imports", "imports/:id", "import-selections/:kind", "plan-adoption"]) {
    assert.ok(config.rewrites.some((entry) =>
      entry.source === `/api/v1/${path}` &&
      entry.destination === `/api/v1/router?__fit_trace_route=${path}`,
    ), `missing data route rewrite for ${path}`);
  }
  assert.ok(existsSync(join(API_DIR, "v1/router.mjs")));
});
