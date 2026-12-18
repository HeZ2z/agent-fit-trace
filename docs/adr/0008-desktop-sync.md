# ADR 0008: Where desktop workout sync runs, and its shared engine

- **Status:** Partially implemented. Foreground daemon-side sync, the shared
  sync engine, desktop schema migrations, guest import consent, and the
  settings surface landed; live packaged verification against a deployed sync
  target remains open (see "Implementation status").
- **Date:** 2026-11-09
- **Scope:** issue #69. The desktop app's sync boundary: daemon-side sync, the
  shared portable engine, and guest data consent.
- **Related:** [`0001-agent-execution-backends.md`](0001-agent-execution-backends.md),
  [`0007-read-only-sandbox-is-not-isolation.md`](0007-read-only-sandbox-is-not-isolation.md),
  [`../mobile.md`](../mobile.md) ("Sync"), [`../local-daemon.md`](../local-daemon.md),
  [`../release.md`](../release.md).

## Context

Two facts frame the decision:

1. **The desktop daemon keeps workouts in LOCAL SQLite.** Each verified
   principal has its own database under the daemon's data directory
   (`docs/local-daemon.md`, "Auth model"). Syncing those records with an
   account needs an explicit path from the local store to the account API.
2. **The mobile app already solved a superset of the sync problem** —
   `mobile/src/sync/`: durable outbox, remote provenance, fingerprinted conflict
   choices, a fenced lease, background triggers (`docs/mobile.md` "Sync").

The product owner chose **explicit sync/upload** for desktop: a desktop user's
records reach the account only through an explicit sync flow.

## Decision

### 1. Sync runs in the DAEMON, not the renderer

This is the load-bearing decision, and it follows from how the existing engine
enforces safety: mobile applies lease generation and consent **inside the SQL
statement** that writes a remote record
(`workoutRepository.ts:250`, the `INSERT … SELECT … WHERE EXISTS (SELECT 1 FROM
sync_lease …) AND EXISTS (SELECT 1 FROM sync_consent …)`), so the check and the
write are one atomic operation.

A renderer-side "check the lease, then POST the workout" cannot reproduce that:
the two steps are separated by an HTTP round trip, and a revoked lease or a
consent change in between silently writes a record the user did not authorise.
Running the runner inside the daemon keeps check-and-write atomic against the
daemon's SQLite, which is where the data actually lives.

The renderer therefore gets **coarse sync commands and status** over HTTP, not
repository access.

### 1a. Credentials: foreground, in-memory, never persisted

This decides whether daemon-side sync is even viable, and it is the part with
no existing mechanism.

The daemon already accepts Supabase credentials when a project is configured
(`daemonServer.ts:589`, composite verifier), and the shared client takes a fixed
bearer per run (`mobile/src/sync/syncClient.ts:78`). So for **user-triggered**
sync the renderer supplies a current access token; the daemon verifies it, binds
the run to that account and destination, and keeps it **in memory only** for the
duration.

On expiry: pause, let the renderer refresh, resume. Fence logout and account
changes so a stale token cannot write under a new principal.

**Unattended/background sync is out of scope** and would need its own secure
persistence and refresh design — the daemon has none today. Saying this
explicitly matters: without it, "sync runs in the daemon" quietly implies a
credential store that does not exist.

### 2. Share the portable engine, keep orchestration platform-owned

A "pure logic only" extraction (six modules, zero platform imports) is **not
real**: `syncCoordinator.ts` imports `openWorkoutDatabase`, `WorkoutRepository`,
and the Expo-backed session store, and its headless path constructs the
repository directly.

So the shared package owns:

- the sync plan and its validation/failure helpers;
- the conflict/apply models and result types;
- trigger/config resolution;
- `runWorkoutSync` and the repository / remote-client **interfaces**;
- account/scope/lease types (moved out of the mobile schema);
- `WorkoutSyncClient`, which already injects fetch and token providers and has
  no storage dependency — its Expo config reader moves to a mobile wrapper.

Platform-owned, not shared: the coordinator, the lifecycle/background
scheduling, credential access, migrations, and the concrete repositories.

`syncModel`'s dependency on mobile's `AuthStatus` becomes a neutral gate type.

**A production adapter must implement the durable capabilities.** Omitting
optional methods silently drops guarantees — most sharply `listUploadCandidates`,
without which nothing is ever uploaded. The desktop daemon gets a SQLite
adapter satisfying the same interface.

**The daemon's schema could not support that, and the mobile migrations could
not be copied.** The daemon stored `workouts(id, date, canonical, record)`
(`packages/fit-trace-store/src/sqlite.ts:17-22`): no `origin` column, and none of
`sync_outbox`, `sync_consent`, `sync_lease`, `sync_remote_membership`. Mobile
has all of them (`mobile/src/data/schema.ts:51-118`), but its migrations also
reference a `created_at` column the desktop schema does not have
(`schema.ts:189`).

So the desktop gets **its own versioned migrations**, not a copy:

- the provenance column plus a backfill policy for pre-existing rows (what
  `origin` do records that predate sync get, and does that make them upload
  candidates?);
- the durable sync tables, with lease and consent enforced in the same
  statement that writes a remote record;
- migration for **every** writer of the desktop store, not just the app — the
  MCP server and the pi extension write through `@agent-fit-trace/store` too
  (`resolveActiveStore`), and a row they write must carry provenance correctly
  or it will be silently un-syncable;
- adapter conformance tests proving the desktop implementation satisfies the
  same interface semantics as mobile's, including the atomic fencing.

Share the engine and the interfaces; keep physical schema and migrations
platform-owned. That split is unchanged — this only makes it implementable.

### 3. Delivery order

Sync blocks *completing* #69, not every merge. Revised order (two reviews
converged on this):

1. **Settings page for CLI selection** — independent, and it consumes what #68
   already exposes (`executablePath`, `version`, `unavailableReason`).
2. **Sync**: shared package extraction, desktop migrations, the daemon SQLite
   adapter, coarse sync endpoints, and the mobile side rewired onto the shared
   code.

### 4. Signing in does not migrate guest data — and must not do so silently

The daemon isolates stores per principal (`server/sqlitePrincipalStores.ts:50`),
and an unauthenticated desktop session writes `guest.db`
(`packages/fit-trace-store/src/identity.ts:165`). On login the active store
switches to `<account_id>.db`.

Nothing migrates. A user who logged workouts for a month and then signed in would
find their history apparently gone.

Per-principal isolation is deliberate and correct, so the answer is an explicit
flow, not a silent copy:

- a user-initiated **"Import guest workouts into this account"** action, with a
  preview of what will be copied and what conflicts;
- idempotent copy that **never overwrites a conflicting id** — the existing
  import semantics already distinguish an identical duplicate from a conflict
  (`packages/fit-trace-store/src/sqlite.ts:148`) and should be reused;
- guest originals are preserved, not moved;
- the operation lives in the daemon, because that is where both databases are.

**Consent is whole-account, and it is this same moment.** The owner chose
account-level consent over per-record enrolment, so there is exactly one
deliberate prompt: the import dialog also asks the user to consent to uploading
this account's records to the chosen destination. Splitting that into two
sequential prompts would ask the same question twice and invite the user to
answer them inconsistently.

What the coarser granularity costs: a user cannot sync a subset of their
workouts. That is acceptable *here* because the product's unit of analysis is
history, not records — a coach reasoning about one session has nothing to
compare against, which is what `analyze_progress` and the trend logic exist to
provide. There is consequently no per-record enrolment affordance on desktop,
and none is planned.

Upload consent remains explicit and destination-bound: changing the approved
sync destination invalidates the consent.

Identity lifecycle also needs an answer: startup rewrites `identity.json` to
guest (`daemonServer.ts:622`), and account store selection alone does not update
the MCP and pi followers that read that file.

## Consequences

**Positive.** One sync engine, one conflict semantic, no per-platform fork. The
security properties stay where they were enforced — inside the write.

**Negative / open work.** The extraction touches the mobile callers, which is
the part with real users today. The daemon gains a SQLite repository adapter
that did not exist. Live packaged verification against a deployed sync target
remains open.

## Decisions taken after review (2026-11-09)

Three questions were open when this ADR was first reviewed. The product owner
resolved them on 2026-11-09; recorded here so a later reader can tell which parts
were reviewed by the two models and which were decided by the owner.

### 1. Sync granularity: whole-account consent

Not per-record enrolment. Rationale and consequences are in §4 — the guest
import dialog is the single consent moment, and the coarser granularity is
acceptable because the product analyses history rather than single sessions.

### 2. Guest state in the settings page: the local CLI section renders normally

The Local CLI section renders normally for a guest — probing local CLIs needs no
account, and hiding a working feature would be wrong.

### 3. Unattended sync: out of scope, its own issue

`#69` ships **foreground sync only**: the user triggers it, the renderer supplies
a current token, the daemon holds it in memory for the run and pauses on expiry
(§1a). No credential is persisted.

The options if it were attempted now, and why each is a decision rather than a
chore:

| Storage | Cost |
| --- | --- |
| OS keychain (macOS Keychain / Windows Credential Manager / libsecret) | three separate implementations; Linux frequently lacks libsecret |
| encrypted file + user-derived key | a passphrase on every start |
| `0600` plaintext file | token on disk — comparable to a browser cookie |
| none | foreground only (chosen) |

Whole-account consent already makes sync a deliberate, user-initiated action, so
foreground is sufficient for this issue. Unattended sync is a separate product
feature ("sync automatically"), and it must solve credential storage in the same
change that introduces it. Folding it in here would spread one security decision
across two features, which is how it gets made twice and inconsistently.

## Implementation status (2026-11-14)

Landed after the sync work (#83):

- The shared sync package owns the plan, conflict/apply models, trigger/config
  resolution, `runWorkoutSync`, and its repository/remote-client interfaces,
  while coordination, scheduling, credentials, migrations, and concrete
  repositories stay platform-owned.
- The desktop schema gains its own versioned migrations for record provenance
  (`origin`) and the durable sync tables (`sync_outbox`, `sync_consent`,
  `sync_lease`), and the daemon provides a SQLite adapter satisfying the shared
  interface, including lease and consent checks inside the write.
- The daemon mounts coarse foreground sync endpoints (`/api/v1/sync/*`) with
  in-memory tokens only; the mobile side runs on the shared code. Sync transfers
  workout records only, with no background sync or delete propagation.
- The guest import flow offers a preview of copies, identical records, and
  conflicts; the explicit import preserves guest originals, skips conflicts, and
  records whole-account upload consent for a later manual sync.

Still open, and why this ADR is not marked Accepted for the whole issue:

- **No live packaged verification.** A packaged build running foreground sync
  against a deployed, approved sync target has not been exercised here; local
  tests cover the seams, not the deployment.
- **Unattended sync remains out of scope** (see "Decisions taken after review").
- **The approved sync destination is build-time configuration.** Changing it
  requires a new desktop build, and a failed build leaves sync disabled rather
  than inheriting a previous approval.

## Review history

Reviewed by two independent models before implementation, both of which changed
this document:

- The first review corrected the extraction boundary: a "pure logic only" split
  is not real because `syncCoordinator.ts` imports the SQLite repository and the
  Expo session store, and it argued the runner belongs in the daemon because
  mobile enforces lease and consent inside the SQL write.
- The second review found that the daemon has no credential lifecycle, that its
  schema cannot support the sync tables, and that guest-to-account migration is
  an unstated product gap. All were verified against the code and are now
  recorded above.
- The product owner then resolved the open questions (2026-11-09): whole-account
  consent, the local CLI section rendering for guests, and unattended sync
  deferred to its own issue. Those are decisions, not review findings.

### Desktop public auth bootstrap

A packaged desktop release carries a generated, versioned public configuration:
channel, public Supabase URL, and publishable key. Release inputs are explicit;
no environment snapshot or provider credential is packaged. A guest-only channel
has no auth pair. Runtime environment overrides replace the whole URL/key pair or
fail; the legacy anonymous-key alias never fills a partial pair. The shell saves
its loopback origin in per-user Electron data and fails when its port is occupied,
so renderer session storage has a stable origin. Account and guest databases
remain separate; sign-in performs no guest import or sync. MCP/pi active-store
selection is not changed by desktop sign-in. Live login, restoration after a
restart, and sign-out were checked in a macOS arm64 package; live token refresh
and two-account switching remain unverified.
