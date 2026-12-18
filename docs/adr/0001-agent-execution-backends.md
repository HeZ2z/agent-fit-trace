# ADR 0001: Agent execution backends and capability discovery

- **Status:** Accepted. Local pi, gated Codex/OpenCode adapters,
  backend-aware App selection, and the durable local journal are implemented.
  Real CLI QA is not complete.
- **Date:** 2026-10-17
- **Scope:** issue #7. This ADR records the shape that is implemented now and the
  constraints any later adapter must satisfy. It is not a claim that Codex or
  OpenCode local coaching is safe on every install.
- **Related:** [`../coaching-api.md`](../coaching-api.md),
  [`../local-launcher.md`](../local-launcher.md),
  [`../local-daemon.md`](../local-daemon.md),
  [`0007-read-only-sandbox-is-not-isolation.md`](0007-read-only-sandbox-is-not-isolation.md).

## Context

Coaching runs execute through the user's local CLI. The event-line protocol is
v1, and `pi` was the only accepted `runtimeId` at first. Issue #7 requires
execution through the user's own local CLI: pi, then Codex and OpenCode.

Three facts constrain the design:

1. **Execution location is not an engine.** A runtime id such as `pi` says
   which CLI protocol is spoken, not where it runs or who pays. Encoding
   location as a runtime id would make the matrix unextendable.
2. **Discovery is a security boundary.** Availability depends on CLI presence,
   CLI authentication, CLI version, and configured adapters. None of that may
   be asserted by the browser.
3. **v1 clients exist.** A request that omits the new selection fields must keep
   running local pi. It must never be reinterpreted as a different execution
   path.

## Decision

### 1. Separate backend, runtime, and location

The contract in `packages/fit-trace-api-contracts/src/coaching.ts` fixes one
backend/runtime/location matrix:

| `backendId` | `runtimeId` | `executionLocation` | State in this slice |
| --- | --- | --- | --- |
| `local-pi` | `pi` | `local` | Implemented, legacy default |
| `local-codex` | `codex` | `local` | Adapter + read-only sandbox gate (ADR 0007); admitted when the installed app-server exposes `item/tool/call`, with `builtinIsolationVerified: false` |
| `local-opencode` | `opencode` | `local` | Adapter + isolation probe; available only with positive evidence |

A runtime id maps to exactly one backend. Naming both a backend and a runtime is
valid only when they match. The registry validates the same matrix at wiring
time, so a mismatch fails startup rather than one request at a time.

### 2. v1 compatibility is explicit

`resolveCoachingBackendSelection` implements the compatibility rule:

- both fields omitted → `local-pi` / `pi` / `local`;
- only `runtimeId` named → that runtime's one backend;
- only `backendId` named → its fixed runtime;
- both named → they must agree.

Legacy runs stored without `backendId` are treated as `local-pi` for replay and
cancel routing.

### 3. Discovery is versioned and truthful

`GET /coaching/capabilities` returns `CoachingCapabilityDiscovery`:

- `discoveryVersion` versions this payload;
- `protocolVersion` keeps constraining the event-line format;
- `capabilityVersion` versions each backend's capability shape.

Capability flags are conservative facts, not intentions. `productReplay` stays
false in the local discovery payload: the launcher keeps a durable local journal
for restart and idempotency safety, but the contract advertises only in-process
replay and does not yet promise restart durability. A local backend's data
destination is `cli-provider`, because the CLI sends prompts and
snapshot-derived context to its configured model provider even though execution
is local. `nativeContinuation` and `cancelConfirmation: "process-exit"` are
advertised only for an adapter that actually implements them. Adapters that
have not proven their native handle or isolation semantics report
`nativeContinuation: false` and `cancelConfirmation: "unsupported"` even while
their backend id exists.

Every known backend appears in the response. An unavailable backend MUST carry a
server-derived reason; an available backend MUST NOT carry one. The reason codes
distinguish `cli-not-installed`, `cli-auth-required`,
`cli-version-unsupported`, `probe-pending`, `adapter-not-implemented`,
`identity-unverified`, and `policy-not-configured`. An adapter is never
advertised available merely because its backend id exists.

### 4. Registry seam: metadata plus an optional factory

`server/coaching/runtimeRegistry.ts` is the only seam between the service and an
execution engine. A registration is:

```ts
{ backendId, runtimeId, executionLocation, displayName, available,
  unavailableReason?, version?, factory? }
```

- duplicates, unknown backends, and matrix mismatches throw at wiring time;
- only an available registration with a factory can launch a run;
- discovery-only registrations omit the factory;
- the legacy `runtimeFactory` option continues to back `local-pi` only and
  never backs Codex or OpenCode.

The launcher registers `local-pi` from its configured factory plus the one
alternative the operator selected. `--runtime` / `FIT_TRACE_RUNTIME` may select
`pi`, `codex`, or `opencode`. A configured Codex/OpenCode runtime is registered
as unavailable with `adapter-not-implemented`. It never silently falls back to pi
under that backend id, and a v1 request still maps to `local-pi`.

### 5. Local CLI protocol strategy

All local adapters share these requirements. They are security and correctness
constraints, not implementation details.

**Transport and process handling**

- Spawn with an argv array; never compose a shell command.
- Keep the coached tool allowlist to `get_training_history` and
  `analyze_progress`. Never expose `bash`, file writes, network tools, MCP
  servers, or unrestricted coding tools to a coached run.
- Use a controlled working directory and a per-product-session native session
  directory separate from snapshot storage.
- Sanitize the child environment: no Supabase/service tokens, no inherited
  session/extension markers. Local CLI auth may come from the user's normal
  config directory; it is never copied into the app or logs.
- Bound input, event count, event bytes, and wall-clock time. Parse only the
  documented event stream; malformed or oversized frames fail the run.
- One terminal state. Report success only after the documented completion
  signal. Report cancellation only after the engine has actually stopped, and
  release capacity only then.
- Native continuation is allowed only for the same account, backend, engine
  version, and controlled session directory. Native session files/thread ids
  are never passed across engines.
- A CLI process is not a security sandbox unless the engine provides one.
  Working-directory confinement and flags are documented as isolation, not as
  an OS boundary.

**pi (implemented)**

- `pi --mode rpc` with strict LF-delimited JSONL framing.
- The existing adapter uses `--tools <allowlist>`, `--no-extensions` (plus an
  explicit `-e` for the Fit Trace extension), `--no-skills`,
  `--no-context-files`, `--no-prompt-templates`, `--no-themes`, a replacement
  `--system-prompt`, a controlled `--session-dir`, and `--session` only for a
  same-session resume.
- Cancel sends `clear_queue` + `abort`, then SIGKILL after a grace period; the
  run settles only after confirmed process exit.
- pi documents that it has no built-in sandbox and that its working folder does
  not restrict filesystem access. The adapter therefore claims bounded
  transport and flag isolation only.

**Codex (adapter implemented; read-only sandbox gate)**

- The adapter targets the documented `codex exec` app-server surface with
  `--json` JSONL events, a read-only sandbox, and a non-escalating approval
  policy; `codex exec resume` is used only for a same-backend/session handle.
- `dynamicTools` only adds client tools; it does not prove that built-in
  shell/file/network/MCP/hook/plugin tools are excluded. Per ADR 0007 the
  adapter is admitted under a read-only sandbox gate when the installed
  app-server exposes the `item/tool/call` flow; writes and network are denied,
  built-in file reads remain possible, and `builtinIsolationVerified` is
  reported false.
- Real CLI version/event/cancel QA is still outstanding; no install is
  advertised as safe merely because the binary exists.

**OpenCode (adapter implemented; isolation-probed)**

- The adapter targets the documented non-interactive `opencode run` surface and
  generates a temporary isolated config/data root with a wildcard-deny,
  exact-domain-tool-allow permission surface. User plugins, MCP servers, hooks,
  and context files are not loaded.
- `--auto` is used only alongside that explicit wildcard-deny definition: it
  suppresses interactive prompts for the two allowlisted custom tools, not as a
  blanket approval. The isolation probe rejects any `ask` rule, and a real CLI
  run still has to verify the deny is enforced before availability.
- Availability requires positive `isolationVerified` evidence from the bounded
  probe (or an explicitly supplied fixture/operator proof). Without that
  evidence the backend reports `plugin-isolation-unproven` and stays unavailable.
- Real CLI version/permission/cancel/native-continuation QA is still outstanding.

Both adapters are registered by the launcher/daemon, but registration is not
availability: the capability probe must pass every time, and no supported
runtime is advertised merely because its backend id exists.

### 6. What is still unverified or not implemented

- Real Codex/OpenCode CLI QA is outstanding. Codex runs under the read-only
  sandbox posture of ADR 0007 (not full built-in isolation); OpenCode needs
  positive wildcard-deny/plugin-only isolation evidence from the installed
  version. Neither is advertised merely because the binary exists.
- The App selector and restart-safe local journal are implemented, but
  real-browser acceptance is still outstanding.
- A local run that was active when the launcher process died is marked
  execution-unconfirmed and keeps its capacity slot. There is no HTTP
  recovery/acknowledgement action yet; clearing it is an operator action on the
  journal after confirming no child process is running.
- The launcher still returns the legacy `PI_UNAVAILABLE` error for callers that
  omit a backend when pi is absent; discovery and the App separately offer other
  available backends. A later cleanup can retire that legacy error without
  changing the terminal contract.

## Evidence

Fetched 2026-10-17. pi facts were checked against both the repo-pinned package
(`@earendil-works/pi-coding-agent@0.85.1`, `node_modules/.../docs`) and the CLI
on `PATH` (`pi 1.0.3`). Codex/OpenCode were not installed for this slice; their
statements below are documentation-only and are not runtime QA.

| Fact used | Source |
| --- | --- |
| pi RPC is LF-delimited JSONL over stdin/stdout; `--mode rpc`; `--session-dir`; `abort` command | Repo-pinned `docs/rpc.md` (0.85.1); `pi 1.0.3` on PATH; <https://pi.dev/docs/latest/rpc> |
| pi has no built-in sandbox; working folder does not restrict access; isolation requires OS/container boundary | Repo-pinned `docs/security.md` (0.85.1) |
| pi `--tools` replaces the tool selection; `--no-extensions`, `--no-skills`, `--system-prompt`, `--session-dir` | Repo `README.md`/`docs` (0.85.1); `pi --help` (1.0.3) |
| Codex `exec` defaults to a read-only sandbox; `--json` emits JSONL; `codex exec resume` continues a session | <https://developers.openai.com/codex/noninteractive>; <https://developers.openai.com/codex/cli/reference> |
| Codex sandbox modes and approvals (`--sandbox read-only`, `--ask-for-approval never`, `--full-auto` = workspace-write) | <https://github.com/openai/codex/blob/main/docs/sandbox.md> |
| OpenCode `run --format json`; `serve` headless HTTP API; `OPENCODE_SERVER_PASSWORD` basic auth; `--auto` auto-approves | <https://opencode.ai/docs/cli/> |
| OpenCode permissions are allow-by-exception; omitted permissions are denied | <https://opencode.ai/docs/permissions> |

## Consequences

**Positive**

- A request cannot drift from `local-pi` to another backend by omitting a field;
  an omitted selection always resolves to `local-pi`.
- Discovery can describe gated engines truthfully without pretending they
  work, and the registry refuses mismatched or duplicate wiring at startup.
- The local journal and idempotent replay are implemented without a new
  dependency.

**Negative / open work**

- The App selector and restart-safe local journal are implemented, but
  real-browser acceptance remains outstanding.
- Codex/OpenCode behavior, permissions, cancel proof, native continuation, and
  OpenCode's positive isolation evidence still need real CLI QA before those
  backends are advertised as safe on an arbitrary install.
- A local run left execution-unconfirmed after an abnormal exit keeps capacity
  held until operator action on the journal.
