import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { after, test } from "node:test";

import { validateWorkoutRecord } from "@agent-fit-trace/core";
import type { WorkoutRecord } from "@agent-fit-trace/core";

/**
 * Real local-Supabase integration: migrations, RLS isolation, and concurrent
 * idempotent creates against the CLI + Docker stack.
 *
 * Run explicitly (never in the default suite, never against cloud):
 *
 *   SUPABASE_URL=http://127.0.0.1:54321 SUPABASE_PUBLISHABLE_KEY=<local key> \
 *   SUPABASE_SERVICE_ROLE_KEY=<local service key> \
 *     FIT_TRACE_SUPABASE_INTEGRATION=1 node --test tests/supabaseIntegration.test.ts
 *
 * The service key is used ONLY here to provision throwaway local test users
 * via the Admin API; all workout assertions use the users' own access tokens
 * so RLS is genuinely exercised. When `FIT_TRACE_SUPABASE_INTEGRATION=1` the
 * suite FAILS (never skips) on missing keys, non-loopback URLs, or an
 * unavailable stack. Mocked suites never claim to prove database isolation —
 * only this file does, and only locally.
 */

const SUPABASE_URL = (process.env.SUPABASE_URL ?? "").replace(/\/+$/, "");
const PUBLISHABLE_KEY =
  process.env.SUPABASE_PUBLISHABLE_KEY ?? process.env.SUPABASE_ANON_KEY ?? "";
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
/** Optional direct Postgres URL, used only for a read-only privilege assertion. */
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const ENABLED = process.env.FIT_TRACE_SUPABASE_INTEGRATION === "1";

function isLoopback(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return host === "127.0.0.1" || host === "localhost";
  } catch {
    return false;
  }
}

// When enabled, misconfiguration is a hard failure, not a skip.
const HARD_FAIL: string | null = !ENABLED
  ? null
  : SUPABASE_URL === "" || PUBLISHABLE_KEY === ""
    ? "FIT_TRACE_SUPABASE_INTEGRATION=1 requires SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY (local `supabase status`)."
    : !isLoopback(SUPABASE_URL)
      ? `refusing non-loopback SUPABASE_URL (${SUPABASE_URL}); integration tests never touch cloud.`
      : null;

const CAN_PROVISION = ENABLED && HARD_FAIL === null && SERVICE_KEY !== "";
const PROVISION_FAIL: string | null =
  ENABLED && HARD_FAIL === null && SERVICE_KEY === ""
    ? "FIT_TRACE_SUPABASE_INTEGRATION=1 requires SUPABASE_SERVICE_ROLE_KEY (local only) to provision throwaway users."
    : null;

function seedRecord(over: Partial<WorkoutRecord> & { id: string; date: string }): WorkoutRecord {
  return validateWorkoutRecord({
    schema_version: 1,
    session_type: "strength",
    exercises: [{ name: "bench_press", sets: [{ weight: 80, reps: 5, rpe: 7 }] }],
    ...over,
  }).record;
}

function headers(token?: string, service = false): Record<string, string> {
  return {
    apikey: PUBLISHABLE_KEY,
    "Content-Type": "application/json",
    ...(service ? { Authorization: `Bearer ${SERVICE_KEY}` } : {}),
    ...(token !== undefined ? { Authorization: `Bearer ${token}` } : {}),
  };
}

async function stackUp(): Promise<boolean> {
  try {
    const response = await fetch(`${SUPABASE_URL}/auth/v1/health`, {
      headers: { apikey: PUBLISHABLE_KEY },
    });
    return response.ok || response.status < 500;
  } catch {
    return false;
  }
}

/** Read a response body exactly once; returns status + raw text + parsed JSON. */
async function readOnce(response: Response): Promise<{ status: number; text: string; json: unknown }> {
  const text = await response.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text) as unknown;
  } catch {
    json = null;
  }
  return { status: response.status, text, json };
}

interface TestUser {
  id: string;
  email: string;
  accessToken: string;
}

const createdUserIds: string[] = [];

async function provisionUser(tag: string): Promise<TestUser> {
  const email = `fit-trace-${tag}-${Date.now()}@example.com`;
  const password = `Test-${Date.now()}-pw!`;
  const created = await fetch(`${SUPABASE_URL}/auth/v1/admin/users`, {
    method: "POST",
    headers: headers(undefined, true),
    body: JSON.stringify({ email, password, email_confirm: true }),
  });
  const createdOnce = await readOnce(created);
  assert.equal(createdOnce.status, 200, `admin user creation failed: ${createdOnce.text.slice(0, 200)}`);
  const createdBody = createdOnce.json as { id: string };
  createdUserIds.push(createdBody.id);
  const signed = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: PUBLISHABLE_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  const signedOnce = await readOnce(signed);
  assert.equal(signedOnce.status, 200, `test user sign-in failed: ${signedOnce.text.slice(0, 200)}`);
  const session = signedOnce.json as { access_token: string };
  return { id: createdBody.id, email, accessToken: session.access_token };
}

async function rpcCreate(token: string, record: WorkoutRecord): Promise<Response> {
  return fetch(`${SUPABASE_URL}/rest/v1/rpc/create_workout`, {
    method: "POST",
    headers: headers(token),
    body: JSON.stringify({
      p_id: record.id,
      p_payload: JSON.parse(JSON.stringify(record)) as unknown,
      p_date: record.date,
    }),
  });
}

async function listPayloads(token: string): Promise<WorkoutRecord[]> {
  const response = await fetch(
    `${SUPABASE_URL}/rest/v1/workouts?select=payload,owner_id,id,date&order=date.asc,id.asc`,
    { headers: headers(token) },
  );
  const once = await readOnce(response);
  assert.equal(once.status, 200, `list failed: ${once.text.slice(0, 200)}`);
  const rows = once.json as { payload: WorkoutRecord }[];
  return rows.map((row) => validateWorkoutRecord(row.payload).record);
}

after(async () => {
  if (!ENABLED || HARD_FAIL !== null || SERVICE_KEY === "" || !isLoopback(SUPABASE_URL)) return;
  for (const id of createdUserIds) {
    try {
      await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${id}`, {
        method: "DELETE",
        headers: headers(undefined, true),
      });
    } catch {
      // Best-effort cleanup of throwaway local users.
    }
  }
});

test("migrations applied: workouts table + RPC reachable, anonymous denied", async (t) => {
  if (!ENABLED) {
    t.skip("skipped: set FIT_TRACE_SUPABASE_INTEGRATION=1 with local SUPABASE_URL + keys to run.");
    return;
  }
  assert.equal(HARD_FAIL, null, HARD_FAIL ?? "misconfigured");
  if (!(await stackUp())) {
    assert.fail("local Supabase stack is not running (`supabase start`).");
  }
  // Anonymous read must not return rows (RLS / no anon policy).
  const anon = await fetch(`${SUPABASE_URL}/rest/v1/workouts?select=id&limit=1`, {
    headers: { apikey: PUBLISHABLE_KEY },
  });
  const anonOnce = await readOnce(anon);
  assert.ok(
    anonOnce.status === 401 || anonOnce.status === 403 || anonOnce.text === "[]",
    `expected anonymous denial or empty, got ${anonOnce.status}: ${anonOnce.text.slice(0, 120)}`,
  );
  // The RPC must exist: an unauthenticated call fails with auth/permission —
  // not with "function not found" (PGRST202 / 404 schema cache miss).
  const rpc = await fetch(`${SUPABASE_URL}/rest/v1/rpc/create_workout`, {
    method: "POST",
    headers: { apikey: PUBLISHABLE_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ p_id: "probe", p_payload: {}, p_date: "2026-09-01" }),
  });
  const rpcOnce = await readOnce(rpc);
  assert.ok(
    !(rpcOnce.status === 404 && rpcOnce.text.includes("PGRST202")),
    `create_workout RPC is missing — run migrations (supabase db reset): ${rpcOnce.text.slice(0, 160)}`,
  );
});

test("RLS: two principals cannot see each other; same business id is separate", async (t) => {
  if (!ENABLED) {
    t.skip("skipped: set FIT_TRACE_SUPABASE_INTEGRATION=1 with local SUPABASE_URL + keys to run.");
    return;
  }
  assert.equal(HARD_FAIL, null, HARD_FAIL ?? "misconfigured");
  assert.equal(PROVISION_FAIL, null, PROVISION_FAIL ?? "missing service key");
  if (!CAN_PROVISION) assert.fail(PROVISION_FAIL ?? "cannot provision");
  if (!(await stackUp())) {
    assert.fail("local Supabase stack is not running (`supabase start`).");
  }
  const userA = await provisionUser("a");
  const userB = await provisionUser("b");

  const recordA = seedRecord({ id: "shared-id", date: "2026-09-01" });
  const createdAResponse = await rpcCreate(userA.accessToken, recordA);
  const createdA = await readOnce(createdAResponse);
  // PostgREST RPC calls answer 200; the API maps `created` to 201 itself.
  assert.equal(createdA.status, 200, `user A create failed: ${createdA.text.slice(0, 200)}`);

  // Same business id, different content, different owner → separate row.
  const recordB = seedRecord({
    id: "shared-id",
    date: "2026-09-02",
    exercises: [{ name: "squat", sets: [{ weight: 100, reps: 5 }] }],
  });
  const createdBResponse = await rpcCreate(userB.accessToken, recordB);
  const createdB = await readOnce(createdBResponse);
  assert.equal(createdB.status, 200, `user B create failed: ${createdB.text.slice(0, 200)}`);

  const listA = await listPayloads(userA.accessToken);
  const listB = await listPayloads(userB.accessToken);
  assert.deepEqual(listA.map((entry) => entry.date), ["2026-09-01"]);
  assert.deepEqual(listB.map((entry) => entry.date), ["2026-09-02"]);

  // Same id + different content under ONE owner → conflict.
  const clashResponse = await rpcCreate(userA.accessToken, { ...recordA, date: "2026-12-31" });
  const clash = await readOnce(clashResponse);
  assert.equal(clash.status, 409, `expected conflict, got ${clash.status}: ${clash.text.slice(0, 200)}`);
});

async function directInsert(
  token: string,
  ownerId: string,
  row: { id: string; date: string; payload: unknown },
): Promise<Response> {
  return fetch(`${SUPABASE_URL}/rest/v1/workouts`, {
    method: "POST",
    headers: { ...headers(token), Prefer: "return=representation" },
    body: JSON.stringify({ owner_id: ownerId, ...row }),
  });
}

test("CHECK constraints reject direct inserts with payload id/date mismatch", async (t) => {
  if (!ENABLED) {
    t.skip("skipped: set FIT_TRACE_SUPABASE_INTEGRATION=1 with local SUPABASE_URL + keys to run.");
    return;
  }
  assert.equal(HARD_FAIL, null, HARD_FAIL ?? "misconfigured");
  assert.equal(PROVISION_FAIL, null, PROVISION_FAIL ?? "missing service key");
  if (!CAN_PROVISION) assert.fail(PROVISION_FAIL ?? "cannot provision");
  if (!(await stackUp())) {
    assert.fail("local Supabase stack is not running (`supabase start`).");
  }
  const user = await provisionUser("check");
  const record = seedRecord({ id: `w-direct-${Date.now()}`, date: "2026-09-04" });

  // A matching direct insert succeeds (RLS own-row + CHECKs agree).
  const valid = await readOnce(await directInsert(user.accessToken, user.id, {
    id: record.id,
    date: record.date,
    payload: record,
  }));
  assert.equal(valid.status, 201, `matching direct insert failed: ${valid.text.slice(0, 200)}`);

  // Payload id disagreeing with the row id is rejected by the CHECK, not only by the RPC.
  const idMismatch = await readOnce(await directInsert(user.accessToken, user.id, {
    id: record.id,
    date: record.date,
    payload: { ...record, id: "smuggled-id" },
  }));
  assert.equal(idMismatch.status, 400, `expected CHECK rejection, got ${idMismatch.status}: ${idMismatch.text.slice(0, 200)}`);
  assert.match(idMismatch.text, /workouts_payload_id_match/);

  // Payload date disagreeing with the row date is rejected likewise.
  const otherId = `w-direct-other-${Date.now()}`;
  const dateMismatch = await readOnce(await directInsert(user.accessToken, user.id, {
    id: otherId,
    date: "2026-09-05",
    payload: { ...record, id: otherId },
  }));
  assert.equal(dateMismatch.status, 400, `expected CHECK rejection, got ${dateMismatch.status}: ${dateMismatch.text.slice(0, 200)}`);
  assert.match(dateMismatch.text, /workouts_payload_date_match/);
});

test("local signup stays denied while invited-user email login works", async (t) => {
  if (!ENABLED) {
    t.skip("skipped: set FIT_TRACE_SUPABASE_INTEGRATION=1 with local SUPABASE_URL + keys to run.");
    return;
  }
  assert.equal(HARD_FAIL, null, HARD_FAIL ?? "misconfigured");
  if (!(await stackUp())) {
    assert.fail("local Supabase stack is not running (`supabase start`).");
  }
  // Public registration must stay denied (`auth.enable_signup = false`):
  // `[auth.email].enable_signup = true` re-enables email *login* only.
  const attempt = await fetch(`${SUPABASE_URL}/auth/v1/signup`, {
    method: "POST",
    headers: { apikey: PUBLISHABLE_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({
      email: `self-signup-${Date.now()}@example.com`,
      password: `Test-${Date.now()}-pw!`,
    }),
  });
  const once = await readOnce(attempt);
  assert.ok(
    once.status >= 400,
    `public signup must be denied, got ${once.status}: ${once.text.slice(0, 200)}`,
  );
});

test("pagination: keyset history over the RPC with special ids and small pages", async (t) => {
  if (!ENABLED) {
    t.skip("skipped: set FIT_TRACE_SUPABASE_INTEGRATION=1 with local SUPABASE_URL + keys to run.");
    return;
  }
  assert.equal(HARD_FAIL, null, HARD_FAIL ?? "misconfigured");
  assert.equal(PROVISION_FAIL, null, PROVISION_FAIL ?? "missing service key");
  if (!CAN_PROVISION) assert.fail(PROVISION_FAIL ?? "cannot provision");
  if (!(await stackUp())) {
    assert.fail("local Supabase stack is not running (`supabase start`).");
  }
  const { createSupabaseWorkoutStore } = await import("../server/db/supabaseWorkouts.ts");
  const { sortRecords } = await import("@agent-fit-trace/core");
  const user = await provisionUser("page");
  const ids = [
    "w-page-01",
    "w-page-02",
    "w-page-03",
    "w-page-04",
    `w-page-"quoted"`,
    "w-page-comma,x",
    "w-page-paren-(x)",
    "w-page-back\\slash",
    "w-page-unicode-你好-🏋️",
    "w-page-space x",
  ];
  // Same-date subgroup (cursor must page by id within one date) plus an
  // earlier and a later date around it.
  const dates = [
    "2026-09-14",
    "2026-09-15",
    "2026-09-15",
    "2026-09-15",
    "2026-09-15",
    "2026-09-15",
    "2026-09-15",
    "2026-09-15",
    "2026-09-15",
    "2026-09-16",
  ];
  const store = createSupabaseWorkoutStore(
    { id: user.id },
    {
      supabaseUrl: SUPABASE_URL,
      publishableKey: PUBLISHABLE_KEY,
      accessToken: user.accessToken,
      pageSize: 3,
      fetchImpl: fetch as typeof fetch,
    },
  );
  for (let i = 0; i < ids.length; i += 1) {
    const created = await store.createWorkout(seedRecord({ id: ids[i] as string, date: dates[i] as string }));
    assert.equal(created.duplicate, false);
  }
  const listed = await store.listWorkouts();
  assert.equal(listed.length, ids.length);
  assert.deepEqual([...new Set(listed.map((entry) => entry.id))].sort(), [...ids].sort());
  // Output order is core's sortRecords (shared by every store); the keyset
  // cursor itself always follows database order, so pages never gap or repeat
  // even when the two orderings disagree on punctuation (see w-page-"quoted").
  const expected = sortRecords(
    ids.map((id, i) => seedRecord({ id: id as string, date: dates[i] as string })),
  );
  assert.deepEqual(
    listed.map((entry) => entry.id),
    expected.map((entry) => entry.id),
  );
});

test("concurrency: parallel identical creates yield one row + duplicates", async (t) => {
  if (!ENABLED) {
    t.skip("skipped: set FIT_TRACE_SUPABASE_INTEGRATION=1 with local SUPABASE_URL + keys to run.");
    return;
  }
  assert.equal(HARD_FAIL, null, HARD_FAIL ?? "misconfigured");
  assert.equal(PROVISION_FAIL, null, PROVISION_FAIL ?? "missing service key");
  if (!CAN_PROVISION) assert.fail(PROVISION_FAIL ?? "cannot provision");
  if (!(await stackUp())) {
    assert.fail("local Supabase stack is not running (`supabase start`).");
  }
  const user = await provisionUser("race");
  const record = seedRecord({ id: `w-race-${Date.now()}`, date: "2026-09-13" });
  const attempts = await Promise.all(
    Array.from({ length: 10 }, async () => {
      const response = await rpcCreate(user.accessToken, record);
      const once = await readOnce(response);
      return { status: once.status, body: once.json };
    }),
  );
  // PostgREST RPC calls answer 200 for both fresh and duplicate creates;
  // the API layer maps `created: true` to 201. Here we assert on the `created`
  // flag directly.
  const fresh = attempts.filter(
    (attempt) =>
      attempt.status === 200 &&
      typeof attempt.body === "object" &&
      attempt.body !== null &&
      (attempt.body as { created?: boolean }).created === true,
  );
  const duplicates = attempts.filter(
    (attempt) =>
      attempt.status === 200 &&
      typeof attempt.body === "object" &&
      attempt.body !== null &&
      (attempt.body as { created?: boolean }).created === false,
  );
  assert.equal(fresh.length, 1, `expected exactly one create, got ${JSON.stringify(attempts)}`);
  assert.equal(duplicates.length, 9);
  const listed = (await listPayloads(user.accessToken)).filter((entry) => entry.id === record.id);
  assert.equal(listed.length, 1);
});

async function importStore(user: TestUser) {
  const { createSupabaseImportMethods } = await import("../server/db/supabaseImports.ts");
  return createSupabaseImportMethods(
    { id: user.id },
    {
      supabaseUrl: SUPABASE_URL,
      publishableKey: PUBLISHABLE_KEY,
      accessToken: user.accessToken,
      fetchImpl: fetch as typeof fetch,
    },
  );
}

async function apiErrorCode(run: Promise<unknown>): Promise<string> {
  try {
    await run;
    return "resolved";
  } catch (error) {
    return String((error as { code?: string }).code ?? "unknown");
  }
}

test("imports: anonymous denied, two owners isolated, selections/adoption owner+kind bound", async (t) => {
  if (!ENABLED) {
    t.skip("skipped: set FIT_TRACE_SUPABASE_INTEGRATION=1 with local SUPABASE_URL + keys to run.");
    return;
  }
  assert.equal(HARD_FAIL, null, HARD_FAIL ?? "misconfigured");
  assert.equal(PROVISION_FAIL, null, PROVISION_FAIL ?? "missing service key");
  if (!CAN_PROVISION) assert.fail(PROVISION_FAIL ?? "cannot provision");
  if (!(await stackUp())) {
    assert.fail("local Supabase stack is not running (`supabase start`).");
  }

  const { analyzeProgress, generateNextPlan } = await import("@agent-fit-trace/core");
  const userA = await provisionUser("imp-a");
  const userB = await provisionUser("imp-b");
  const workout = seedRecord({ id: `w-imports-${Date.now()}`, date: "2026-09-20" });
  const analysisInput = {
    kind: "analysis" as const,
    payload_schema_version: 1 as const,
    payload: analyzeProgress([workout]),
  };
  const planInput = {
    kind: "plan" as const,
    payload_schema_version: 1 as const,
    payload: generateNextPlan([workout], { goal: "add 5 kg to bench" }),
  };

  // Anonymous callers cannot execute any import RPC or read the table.
  for (const [name, body] of [
    ["list_imported_artifacts_page", { p_kind: null, p_after_created_at: null, p_after_id: null, p_limit: 1 }],
    ["get_imported_artifact", { p_id: `analysis:v1:${"0".repeat(64)}` }],
    ["save_imported_artifact", {
      p_kind: "analysis",
      p_id: `analysis:v1:${"0".repeat(64)}`,
      p_payload_schema_version: 1,
      p_payload: {},
      p_source_filename: null,
      p_source_record_ids: [],
      p_content_digest: "0".repeat(64),
    }],
    ["get_artifact_selection", { p_kind: "analysis" }],
    ["set_artifact_selection", { p_kind: "analysis", p_artifact_id: null }],
    ["get_plan_adoption", {}],
    ["set_plan_adoption", { p_artifact_id: null, p_confirmed_digest: null }],
  ] as const) {
    const response = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${name}`, {
      method: "POST",
      headers: { apikey: PUBLISHABLE_KEY, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const once = await readOnce(response);
    assert.ok(
      once.status === 401 || once.status === 403 || once.status === 404,
      `anonymous ${name} must be denied, got ${once.status}: ${once.text.slice(0, 160)}`,
    );
  }
  const anonTable = await readOnce(
    await fetch(`${SUPABASE_URL}/rest/v1/imported_artifacts?select=id`, {
      headers: { apikey: PUBLISHABLE_KEY },
    }),
  );
  assert.ok(
    anonTable.status === 401 || anonTable.status === 403 || anonTable.text === "[]",
    `anonymous table read must be denied or empty, got ${anonTable.status}`,
  );

  const createdWorkout = await readOnce(await rpcCreate(userA.accessToken, workout));
  assert.equal(createdWorkout.status, 200, createdWorkout.text.slice(0, 200));
  const workoutsBefore = await listPayloads(userA.accessToken);

  const storeA = await importStore(userA);
  const storeB = await importStore(userB);
  const savedAnalysis = await storeA.saveImportedArtifact(analysisInput);
  assert.equal(savedAnalysis.duplicate, false);
  const retry = await storeA.saveImportedArtifact(analysisInput);
  assert.equal(retry.duplicate, true);
  assert.deepEqual(retry.artifact, savedAnalysis.artifact);

  assert.equal((await storeB.listImportedArtifacts()).items.length, 0);
  assert.equal(
    await apiErrorCode(storeB.getImportedArtifact(savedAnalysis.artifact.id)),
    "NOT_FOUND",
  );

  const savedPlan = await storeA.saveImportedArtifact(planInput);
  await storeA.setArtifactSelection("analysis", savedAnalysis.artifact.id);
  await storeA.setArtifactSelection("plan", savedPlan.artifact.id);
  assert.deepEqual(await storeA.getArtifactSelection("plan"), {
    artifact_id: savedPlan.artifact.id,
  });
  // Selecting across kinds is rejected by both the RPC and the composite FK.
  assert.equal(
    await apiErrorCode(storeA.setArtifactSelection("plan", savedAnalysis.artifact.id)),
    "VALIDATION_ERROR",
  );

  // Adoption requires a plan, the exact digest, and the same owner.
  assert.equal(
    await apiErrorCode(
      storeA.setPlanAdoption({
        artifact_id: savedAnalysis.artifact.id,
        confirmed_digest: savedAnalysis.artifact.content_digest,
      }),
    ),
    "VALIDATION_ERROR",
  );
  assert.equal(
    await apiErrorCode(
      storeA.setPlanAdoption({
        artifact_id: savedPlan.artifact.id,
        confirmed_digest: savedAnalysis.artifact.content_digest,
      }),
    ),
    "VALIDATION_ERROR",
  );
  assert.equal(
    await apiErrorCode(
      storeB.setPlanAdoption({
        artifact_id: savedPlan.artifact.id,
        confirmed_digest: savedPlan.artifact.content_digest,
      }),
    ),
    "NOT_FOUND",
  );
  const adopted = await storeA.setPlanAdoption({
    artifact_id: savedPlan.artifact.id,
    confirmed_digest: savedPlan.artifact.content_digest,
  });
  assert.equal(adopted?.artifact_id, savedPlan.artifact.id);
  assert.equal(adopted?.confirmed_at === undefined, false);
  assert.equal(await storeA.getPlanAdoption().then((value) => value?.artifact_id), savedPlan.artifact.id);

  // Importing and selecting/adopting never touches the old workout.
  const workoutsAfter = await listPayloads(userA.accessToken);
  assert.deepEqual(workoutsAfter, workoutsBefore);

  const bOnly = await storeB.saveImportedArtifact({
    kind: "analysis",
    payload_schema_version: 1,
    payload: analyzeProgress([
      seedRecord({
        id: `w-imports-b-${Date.now()}`,
        date: "2026-09-23",
        exercises: [{ name: "squat", sets: [{ weight: 120, reps: 3 }] }],
      }),
    ]),
  });

  // Direct cross-owner selections/adoptions are blocked by the composite FKs.
  const crossOwnerSelection = await readOnce(
    await fetch(`${SUPABASE_URL}/rest/v1/artifact_preferences`, {
      method: "POST",
      headers: { ...headers(userA.accessToken), Prefer: "return=representation" },
      body: JSON.stringify({
        owner_id: userA.id,
        kind: "analysis",
        artifact_id: bOnly.artifact.id,
      }),
    }),
  );
  assert.ok(
    crossOwnerSelection.status === 400 || crossOwnerSelection.status === 409,
    `cross-owner selection must be rejected by the FK, got ${crossOwnerSelection.status}: ${crossOwnerSelection.text.slice(0, 200)}`,
  );

  const crossSelection = await readOnce(
    await fetch(`${SUPABASE_URL}/rest/v1/artifact_preferences`, {
      method: "POST",
      headers: { ...headers(userA.accessToken), Prefer: "return=representation" },
      body: JSON.stringify({
        owner_id: userA.id,
        kind: "plan",
        artifact_id: savedAnalysis.artifact.id,
      }),
    }),
  );
  assert.ok(
    crossSelection.status === 400 || crossSelection.status === 409,
    `cross-kind selection must be rejected by the FK, got ${crossSelection.status}: ${crossSelection.text.slice(0, 200)}`,
  );
  const crossAdoption = await readOnce(
    await fetch(`${SUPABASE_URL}/rest/v1/plan_adoptions`, {
      method: "POST",
      headers: { ...headers(userA.accessToken), Prefer: "return=representation" },
      body: JSON.stringify({
        owner_id: userA.id,
        artifact_id: savedPlan.artifact.id,
        kind: "plan",
        confirmed_digest: savedAnalysis.artifact.content_digest,
      }),
    }),
  );
  assert.ok(
    crossAdoption.status === 400 || crossAdoption.status === 409,
    `cross-digest adoption must be rejected by the FK, got ${crossAdoption.status}: ${crossAdoption.text.slice(0, 200)}`,
  );
});

test("imports: direct artifact writes are denied and TRUNCATE is not granted", async (t) => {
  if (!ENABLED) {
    t.skip("skipped: set FIT_TRACE_SUPABASE_INTEGRATION=1 with local SUPABASE_URL + keys to run.");
    return;
  }
  assert.equal(HARD_FAIL, null, HARD_FAIL ?? "misconfigured");
  assert.equal(PROVISION_FAIL, null, PROVISION_FAIL ?? "missing service key");
  if (!CAN_PROVISION) assert.fail(PROVISION_FAIL ?? "cannot provision");
  if (!(await stackUp())) {
    assert.fail("local Supabase stack is not running (`supabase start`).");
  }

  const { analyzeProgress } = await import("@agent-fit-trace/core");
  const user = await provisionUser("immutable");
  const store = await importStore(user);
  const record = seedRecord({ id: `w-immutable-${Date.now()}`, date: "2026-09-21" });
  const saved = await store.saveImportedArtifact({
    kind: "analysis",
    payload_schema_version: 1,
    payload: analyzeProgress([record]),
  });
  const id = saved.artifact.id;
  const digest = saved.artifact.content_digest;

  const directInsert = await readOnce(
    await fetch(`${SUPABASE_URL}/rest/v1/imported_artifacts`, {
      method: "POST",
      headers: { ...headers(user.accessToken), Prefer: "return=representation" },
      body: JSON.stringify({
        owner_id: user.id,
        id,
        kind: "analysis",
        schema_version: 1,
        payload_schema_version: 1,
        source: "file_import",
        source_filename: null,
        source_record_ids: saved.artifact.source_record_ids,
        content_digest: digest,
        payload: saved.artifact.payload,
      }),
    }),
  );
  assert.ok(
    directInsert.status === 401 || directInsert.status === 403,
    `direct INSERT must be denied, got ${directInsert.status}: ${directInsert.text.slice(0, 200)}`,
  );

  const patch = await readOnce(
    await fetch(`${SUPABASE_URL}/rest/v1/imported_artifacts?id=eq.${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: { ...headers(user.accessToken), Prefer: "return=representation" },
      body: JSON.stringify({ source_filename: "forged.json" }),
    }),
  );
  assert.ok(
    patch.status === 401 || patch.status === 403,
    `UPDATE must be denied, got ${patch.status}: ${patch.text.slice(0, 200)}`,
  );

  const deleted = await readOnce(
    await fetch(`${SUPABASE_URL}/rest/v1/imported_artifacts?id=eq.${encodeURIComponent(id)}`, {
      method: "DELETE",
      headers: { ...headers(user.accessToken), Prefer: "return=representation" },
    }),
  );
  assert.ok(
    deleted.status === 401 || deleted.status === 403,
    `DELETE must be denied, got ${deleted.status}: ${deleted.text.slice(0, 200)}`,
  );

  // TRUNCATE has no PostgREST surface. Never execute it here: even inside a
  // transaction, a mistaken grant would run a destructive statement against
  // the shared local database. Ask the catalog whether the role holds the
  // privilege instead; this is read-only and cannot delete anything.
  if (DB_URL === "" || !isLoopback(SUPABASE_URL)) {
    t.diagnostic(
      "TRUNCATE privilege not checked: set SUPABASE_DB_URL to the local Postgres URL (psql) to run it.",
    );
    return;
  }
  const privilege = spawnSync(
    "psql",
    [
      DB_URL,
      "-v",
      "ON_ERROR_STOP=1",
      "-t",
      "-A",
      "-c",
      "select has_table_privilege('authenticated', 'public.imported_artifacts', 'TRUNCATE')::text;",
    ],
    { encoding: "utf8" },
  );
  if (privilege.error !== undefined || privilege.status === null) {
    t.diagnostic(
      `TRUNCATE privilege not checked: psql unavailable (${privilege.error?.message ?? "no status"}).`,
    );
    return;
  }
  assert.equal(
    privilege.status,
    0,
    `read-only privilege query failed: ${privilege.stderr.slice(0, 200)}`,
  );
  assert.equal(
    privilege.stdout.trim(),
    "false",
    "authenticated must not hold TRUNCATE on imported_artifacts",
  );

  // The row still exists after all denial attempts.
  const stored = await store.getImportedArtifact(id);
  assert.deepEqual(stored, saved.artifact);
});

test("imports: the save RPC rejects invalid drafts and forged source/id refs", async (t) => {
  if (!ENABLED) {
    t.skip("skipped: set FIT_TRACE_SUPABASE_INTEGRATION=1 with local SUPABASE_URL + keys to run.");
    return;
  }
  assert.equal(HARD_FAIL, null, HARD_FAIL ?? "misconfigured");
  assert.equal(PROVISION_FAIL, null, PROVISION_FAIL ?? "missing service key");
  if (!CAN_PROVISION) assert.fail(PROVISION_FAIL ?? "cannot provision");
  if (!(await stackUp())) {
    assert.fail("local Supabase stack is not running (`supabase start`).");
  }

  const { analyzeProgress, generateNextPlan } = await import("@agent-fit-trace/core");
  const user = await provisionUser("forged");
  const record = seedRecord({ id: `w-forged-${Date.now()}`, date: "2026-09-22" });
  const analysis = analyzeProgress([record]);
  const plan = generateNextPlan([record], { goal: "add 5 kg to bench" });
  const zeroDigest = "0".repeat(64);

  async function saveRpc(body: Record<string, unknown>) {
    const response = await fetch(`${SUPABASE_URL}/rest/v1/rpc/save_imported_artifact`, {
      method: "POST",
      headers: headers(user.accessToken),
      body: JSON.stringify(body),
    });
    const once = await readOnce(response);
    return once;
  }

  // id must equal kind:v1:digest.
  const forgedId = await saveRpc({
    p_kind: "analysis",
    p_id: `analysis:v1:${"1".repeat(64)}`,
    p_payload_schema_version: 1,
    p_payload: analysis,
    p_source_filename: null,
    p_source_record_ids: analysis.source_records,
    p_content_digest: zeroDigest,
  });
  assert.equal(forgedId.status, 400, forgedId.text.slice(0, 200));

  // Denormalized source refs must equal the payload refs.
  const forgedSource = await saveRpc({
    p_kind: "analysis",
    p_id: `analysis:v1:${zeroDigest}`,
    p_payload_schema_version: 1,
    p_payload: analysis,
    p_source_filename: null,
    p_source_record_ids: [],
    p_content_digest: zeroDigest,
  });
  assert.equal(forgedSource.status, 400, forgedSource.text.slice(0, 200));

  // A plan must be an unconfirmed draft even when the caller supplies a
  // structurally valid id/digest pair.
  const forgedDraft = await saveRpc({
    p_kind: "plan",
    p_id: `plan:v1:${zeroDigest}`,
    p_payload_schema_version: 1,
    p_payload: { ...plan, is_draft: false, requires_confirmation: false },
    p_source_filename: null,
    p_source_record_ids: plan.based_on.source_records,
    p_content_digest: zeroDigest,
  });
  assert.equal(forgedDraft.status, 400, forgedDraft.text.slice(0, 200));

  // `requires_confirmation` must be a JSON boolean: the string "true" is not
  // acceptable even though `is_draft` is a real boolean true.
  const forgedConfirmationType = await saveRpc({
    p_kind: "plan",
    p_id: `plan:v1:${zeroDigest}`,
    p_payload_schema_version: 1,
    p_payload: { ...plan, is_draft: true, requires_confirmation: "true" },
    p_source_filename: null,
    p_source_record_ids: plan.based_on.source_records,
    p_content_digest: zeroDigest,
  });
  assert.equal(forgedConfirmationType.status, 400, forgedConfirmationType.text.slice(0, 200));

  // Payload byte limit (60 * 1024) is enforced before insert. The large
  // unknown field keeps every existing shape check satisfied.
  const oversized = await saveRpc({
    p_kind: "analysis",
    p_id: `analysis:v1:${zeroDigest}`,
    p_payload_schema_version: 1,
    p_payload: { ...analysis, unknown_bloat: "x".repeat(70000) },
    p_source_filename: null,
    p_source_record_ids: analysis.source_records,
    p_content_digest: zeroDigest,
  });
  assert.equal(oversized.status, 400, oversized.text.slice(0, 200));

  // A null source id list is rejected even though the helper/table are NOT NULL.
  const nullSourceIds = await saveRpc({
    p_kind: "analysis",
    p_id: `analysis:v1:${zeroDigest}`,
    p_payload_schema_version: 1,
    p_payload: analysis,
    p_source_filename: null,
    p_source_record_ids: null,
    p_content_digest: zeroDigest,
  });
  assert.equal(nullSourceIds.status, 400, nullSourceIds.text.slice(0, 200));

  // Independent analysis shape checks (metrics object required).
  const missingMetrics = await saveRpc({
    p_kind: "analysis",
    p_id: `analysis:v1:${zeroDigest}`,
    p_payload_schema_version: 1,
    p_payload: { ...analysis, metrics: null },
    p_source_filename: null,
    p_source_record_ids: analysis.source_records,
    p_content_digest: zeroDigest,
  });
  assert.equal(missingMetrics.status, 400, missingMetrics.text.slice(0, 200));

  // Independent plan shape checks (recommendations/safety_notes arrays required).
  const missingRecommendations = await saveRpc({
    p_kind: "plan",
    p_id: `plan:v1:${zeroDigest}`,
    p_payload_schema_version: 1,
    p_payload: { ...plan, recommendations: null },
    p_source_filename: null,
    p_source_record_ids: plan.based_on.source_records,
    p_content_digest: zeroDigest,
  });
  assert.equal(missingRecommendations.status, 400, missingRecommendations.text.slice(0, 200));

  const missingSafetyNotes = await saveRpc({
    p_kind: "plan",
    p_id: `plan:v1:${zeroDigest}`,
    p_payload_schema_version: 1,
    p_payload: { ...plan, safety_notes: null },
    p_source_filename: null,
    p_source_record_ids: plan.based_on.source_records,
    p_content_digest: zeroDigest,
  });
  assert.equal(missingSafetyNotes.status, 400, missingSafetyNotes.text.slice(0, 200));

  // None of the rejected writes created a row.
  const store = await importStore(user);
  assert.equal((await store.listImportedArtifacts()).items.length, 0);
});
