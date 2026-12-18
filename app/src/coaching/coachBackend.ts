import {
  COACHING_BACKEND_DEFINITIONS,
  isCoachingBackendId,
} from "@agent-fit-trace/api-contracts";
import type {
  CoachingBackendDescriptor,
  CoachingBackendId,
  CoachingDataSnapshot,
  CoachingEventEnvelope,
  CoachingRuntimeId,
  SubmitCoachingRunInput,
} from "@agent-fit-trace/api-contracts";

/**
 * Backend selection is a UI concern only for THIS slice: the server remains
 * the authority for availability and entitlement. These helpers describe the
 * options the user may choose, never assert them to the server as facts.
 */

export type CoachMode = "explicit" | "launcher" | "inactive";

export type CoachOrigin = "local";

export interface CoachBackendOption {
  id: CoachingBackendId;
  runtimeId: CoachingRuntimeId;
  label: string;
  location: CoachOrigin;
  available: boolean;
  unavailableReason?: { code: string; message: string };
  /**
   * Version and resolved executable path the SERVER reported for a local CLI.
   *
   * These are evidence, never client-side guesses: the settings page shows
   * which binary the probe checked and the run will spawn. Both are optional
   * because discovery may not have resolved a version (or any executable), and
   * inventing either would contradict the server-derived availability rule.
   */
  version?: string;
  executablePath?: string;
}

/** The subset of the local coaching client the lifecycle owner drives. */
export interface CoachRunClient {
  readonly isBootstrapped: boolean;
  bootstrap(): Promise<unknown>;
  createSession(id?: string): Promise<{ id: string }>;
  createSnapshot(filter?: { from?: string; to?: string }): Promise<CoachingDataSnapshot>;
  submitRun(input: SubmitCoachingRunInput): Promise<{
    run: { id: string; sessionId: string; snapshot: CoachingDataSnapshot };
    lastSeq: number;
    replayed: boolean;
  }>;
  readSession(id: string): Promise<{ id: string }>;
  readRun(id: string): Promise<{
    run: { id: string; sessionId: string; snapshot: CoachingDataSnapshot };
    lastSeq: number;
    firstSeq?: number;
    expiresAt?: number;
  }>;
  cancelRun(
    runId: string,
    reason?: string,
    cleanup?: {
      accessToken?: string | null;
      capability?: string | null;
    },
  ): Promise<unknown>;
  subscribeRunEvents(
    input: { runId: string; sessionId: string; fromSeq?: number },
    onEvent: (envelope: CoachingEventEnvelope) => void,
    options?: { signal?: AbortSignal },
  ): { close(): void; done: Promise<{ aborted: boolean; lastConsumed: number }> };
  capabilitySnapshot(): string | null;
  discardCredentials(): void;
  /**
   * React-lifecycle teardown that must NOT invalidate a still-valid tab
   * capability. Unmount (including StrictMode's setup/cleanup replay) is not
   * logout or an account switch; the tab-scoped mirror stays reusable.
   */
  detachForUnmount(): void;
  logout(cleanup?: { accessToken?: string | null; capability?: string | null }): Promise<unknown>;
}

const PREFERENCE_KEY_PREFIX = "fit-trace.coach.backend.v1:";

export function localPiOption(piAvailable: boolean | null): CoachBackendOption {
  if (piAvailable === false) {
    return {
      id: "local-pi",
      runtimeId: "pi",
      label: "pi CLI (local)",
      location: "local",
      available: false,
      unavailableReason: {
        code: "cli-not-installed",
        message: "pi is not installed on this machine. Install pi to run the local coach.",
      },
    };
  }
  return {
    id: "local-pi",
    runtimeId: "pi",
    label: "pi CLI (local)",
    location: "local",
    available: true,
  };
}

export function descriptorToOption(descriptor: CoachingBackendDescriptor): CoachBackendOption {
  return {
    id: descriptor.backendId,
    runtimeId: descriptor.runtimeId,
    label: descriptor.displayName,
    location: descriptor.executionLocation,
    available: descriptor.available,
    ...(descriptor.unavailableReason === undefined
      ? {}
      : { unavailableReason: { ...descriptor.unavailableReason } }),
    ...(descriptor.version === undefined ? {} : { version: descriptor.version }),
    ...(descriptor.executablePath === undefined
      ? {}
      : { executablePath: descriptor.executablePath }),
  };
}

export function initialBackendOptions(input: {
  mode: CoachMode;
  piAvailable: boolean | null;
}): CoachBackendOption[] {
  // The default local client is the legacy pi transport; explicit tests and
  // the launcher both opt into it. `inactive` only exists when the Coach route
  // is hidden, so mounting the screen directly (tests/embedding) keeps the
  // legacy default instead of advertising an empty selector.
  if (input.mode === "explicit" || input.mode === "launcher" || input.mode === "inactive") {
    return [localPiOption(input.piAvailable)];
  }
  return [];
}

export function defaultCoachBackend(input: {
  mode: CoachMode;
  accountId: string | null;
}): CoachingBackendId | null {
  if (input.mode === "explicit" || input.mode === "inactive") {
    return "local-pi";
  }
  // Launcher mode honours a stored local preference. It previously returned
  // `local-pi` unconditionally, so choosing another local backend in settings
  // survived until the next reload and then silently reverted — the radio said
  // Codex while the run used pi.
  if (input.mode === "launcher") {
    if (input.accountId === null) return null;
    // A saved choice survives, even when it is currently unavailable: silently
    // switching to another backend would change the cost/privacy boundary.
    return readBackendPreference(input.accountId);
  }
  return null;
}

/** Preserve an explicit server selection; otherwise use only verified local options. */
export type LocalSelectionSource = "preference" | "runtime" | "automatic" | "server" | "none";

/** A user preference outranks the server's explicit runtime and automatic choice. */
export function resolveLocalBackendChoice(input: {
  preference: CoachingBackendId | null;
  defaultId: string | null;
  defaultSource?: "runtime" | "automatic" | null;
  options: readonly CoachBackendOption[];
}): { backendId: CoachingBackendId | null; source: LocalSelectionSource } {
  if (input.preference !== null) return { backendId: input.preference, source: "preference" };
  if (input.defaultId !== null && isCoachingBackendId(input.defaultId)) {
    return { backendId: input.defaultId, source: input.defaultSource ?? "server" };
  }
  for (const id of ["local-pi", "local-codex", "local-opencode"] as const) {
    if (input.options.some((option) => option.id === id && option.available)) return { backendId: id, source: "automatic" };
  }
  return { backendId: null, source: "none" };
}

export function selectLocalBackend(defaultId: string | null, options: readonly CoachBackendOption[]): CoachingBackendId | null {
  return resolveLocalBackendChoice({ preference: null, defaultId, options }).backendId;
}

/**
 * Pick the selection for the NEXT run.
 *
 * Ordering is deliberate:
 * 1. a saved preference always wins, even if it is currently unavailable —
 *    submission is then blocked instead of silently changing cost/privacy;
 * 2. otherwise the existing local ordering applies.
 */
export function preferredBackendChoice(input: {
  preference: CoachingBackendId | null;
  defaultId: string | null;
  defaultSource?: "runtime" | "automatic" | null;
  options: readonly CoachBackendOption[];
}): { backendId: CoachingBackendId | null; source: LocalSelectionSource } {
  return resolveLocalBackendChoice({
    preference: input.preference,
    defaultId: input.defaultId,
    defaultSource: input.defaultSource,
    options: input.options,
  });
}

/** Backend selection sent to the LOCAL submit route; legacy pi omits it. */
export function localBackendSelection(backendId: CoachingBackendId): {
  backendId?: CoachingBackendId;
  runtimeId?: CoachingRuntimeId;
} {
  if (backendId === "local-pi") return {};
  return { backendId, runtimeId: COACHING_BACKEND_DEFINITIONS[backendId].runtimeId };
}

/**
 * Mode-bound restore compatibility. The launcher serves the local connector
 * routes; a non-launcher session cannot address a local launcher run. In that
 * case the v2 record is retained and surfaced as "start the original
 * connector", never cleared or replayed through another backend.
 */
export function isBackendSupportedInMode(
  _backendId: CoachingBackendId,
  mode: CoachMode,
): boolean {
  return mode === "explicit" || mode === "launcher";
}

export function readBackendPreference(accountId: string): CoachingBackendId | null {
  try {
    const storage = globalThis.localStorage;
    if (storage === undefined || storage === null) return null;
    const raw = storage.getItem(`${PREFERENCE_KEY_PREFIX}${encodeURIComponent(accountId)}`);
    if (raw === null) return null;
    return isCoachingBackendId(raw) ? raw : null;
  } catch {
    return null;
  }
}

export function writeBackendPreference(
  accountId: string,
  backendId: CoachingBackendId,
): void {
  try {
    const storage = globalThis.localStorage;
    if (storage === undefined || storage === null) return;
    storage.setItem(
      `${PREFERENCE_KEY_PREFIX}${encodeURIComponent(accountId)}`,
      backendId,
    );
  } catch {
    // Preference persistence is best-effort; the current selection still wins.
  }
}
