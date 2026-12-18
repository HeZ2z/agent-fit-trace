import { describe, expect, it } from "vitest";
import type { CoachingBackendDescriptor } from "@agent-fit-trace/api-contracts";
import {
  defaultCoachBackend,
  writeBackendPreference,
  descriptorToOption,
  isBackendSupportedInMode,
  localPiOption,
  preferredBackendChoice,
  selectLocalBackend,
  resolveLocalBackendChoice,
} from "./coachBackend.ts";

describe("mode-bound restore compatibility", () => {
  it("lets the launcher replay local runs", () => {
    expect(isBackendSupportedInMode("local-pi", "launcher")).toBe(true);
    expect(isBackendSupportedInMode("local-codex", "launcher")).toBe(true);
  });

  it("keeps explicit embedding replayable and inactive mode unsupported", () => {
    expect(isBackendSupportedInMode("local-pi", "explicit")).toBe(true);
    expect(isBackendSupportedInMode("local-pi", "inactive")).toBe(false);
  });
});

describe("local default with a launcher", () => {
  it("keeps a stored local preference instead of silently switching", () => {
    const choice = preferredBackendChoice({
      preference: "local-codex",
      defaultId: null,
      options: [localPiOption(true)],
    });
    expect(choice.backendId).toBe("local-codex");
    expect(choice.source).toBe("preference");
  });

  it("falls back to the automatic local choice when no preference is stored", () => {
    const choice = preferredBackendChoice({
      preference: null,
      defaultId: null,
      options: [localPiOption(true)],
    });
    expect(choice).toEqual({ backendId: "local-pi", source: "automatic" });
  });

  it("uses the server's explicit local default ahead of automatic selection", () => {
    expect(
      preferredBackendChoice({
        preference: null,
        defaultId: "local-codex",
        defaultSource: "runtime",
        options: [localPiOption(true)],
      }),
    ).toEqual({ backendId: "local-codex", source: "runtime" });
  });
});

describe("local pi availability messaging", () => {
  it("the launcher's own reason survives the piAvailable=false path", () => {
    // Regression for the inversion this project fixed twice: when a packaged
    // build lacks its extension, the server says so. Flattening every
    // `piAvailable === false` into the "install pi" text would send the user to
    // fix a CLI that is already installed.
    const serverSays = descriptorToOption({
      backendId: "local-pi",
      runtimeId: "pi",
      executionLocation: "local",
      displayName: "pi CLI (local)",
      available: false,
      unavailableReason: {
        code: "cli-version-unsupported",
        message: "pi CLI is installed, but no Fit Trace extension was found.",
      },
      capabilities: {
        capabilityVersion: 1,
        protocolVersion: 1,
        tools: ["get_training_history", "analyze_progress"],
        productReplay: false,
        nativeContinuation: true,
        cancelConfirmation: "process-exit",
        maxInputBytes: 1024,
        maxEvents: 10,
        maxEventBytes: 1024,
        accountEligibility: "not-required",
        quotaReservation: "not-required",
        dataDestination: "cli-provider",
      },
    });
    expect(serverSays.available).toBe(false);
    expect(serverSays.unavailableReason?.code).toBe("cli-version-unsupported");
    expect(serverSays.unavailableReason?.message).toContain("extension");

    // The fallback text is still what a genuinely absent CLI gets, so the two
    // states remain distinguishable rather than collapsing into one.
    expect(localPiOption(false).unavailableReason?.code).toBe("cli-not-installed");
  });
});

describe("a saved local preference survives a reload", () => {
  it("launcher mode adopts a stored non-pi backend", () => {
    // Regression: `defaultCoachBackend` returned `local-pi` unconditionally in
    // launcher mode, so choosing Codex in settings survived only until the next
    // reload — the radio said Codex while the run used pi.
    writeBackendPreference("user-a", "local-codex");
    expect(defaultCoachBackend({ mode: "launcher", accountId: "user-a" })).toBe("local-codex");
  });

  it("waits for discovery with no local preference", () => {
    expect(defaultCoachBackend({ mode: "launcher", accountId: "user-b" })).toBeNull();
  });

  it("a guest waits for discovery", () => {
    expect(defaultCoachBackend({ mode: "launcher", accountId: null })).toBeNull();
  });
});


describe("local automatic selection", () => {
  const pi = localPiOption(true);
  const codex = { ...pi, id: "local-codex" as const, available: true };
  const openCode = { ...pi, id: "local-opencode" as const, available: true };
  it("uses stable priority among verified available options", () => {
    expect(selectLocalBackend(null, [openCode, codex, pi])).toBe("local-pi");
    expect(selectLocalBackend(null, [{ ...pi, available: false }, openCode, codex])).toBe("local-codex");
    expect(selectLocalBackend(null, [{ ...pi, available: false }, { ...codex, available: false }])).toBeNull();
  });
  it("keeps an explicit unavailable default visible", () => {
    expect(selectLocalBackend("local-pi", [{ ...pi, available: false }, codex])).toBe("local-pi");
  });
});


it("selection records preference, runtime, automatic and empty provenance", () => {
  const pi = localPiOption(false);
  const codex = { ...pi, id: "local-codex" as const, available: true };
  const options = [pi, codex];
  expect(resolveLocalBackendChoice({ preference: "local-pi", defaultId: "local-codex", defaultSource: "runtime", options })).toEqual({ backendId: "local-pi", source: "preference" });
  expect(resolveLocalBackendChoice({ preference: null, defaultId: "local-pi", defaultSource: "runtime", options })).toEqual({ backendId: "local-pi", source: "runtime" });
  expect(resolveLocalBackendChoice({ preference: null, defaultId: "local-codex", defaultSource: "automatic", options })).toEqual({ backendId: "local-codex", source: "automatic" });
  expect(resolveLocalBackendChoice({ preference: null, defaultId: null, options: [pi] })).toEqual({ backendId: null, source: "none" });
  expect(resolveLocalBackendChoice({ preference: null, defaultId: "local-pi", options })).toEqual({ backendId: "local-pi", source: "server" });
});

describe("local CLI evidence", () => {
  const descriptor: CoachingBackendDescriptor = {
    backendId: "local-pi",
    runtimeId: "pi",
    executionLocation: "local",
    displayName: "pi CLI (local)",
    available: true,
    version: "1.5.2",
    executablePath: "/opt/fit-trace/bin/pi",
    capabilities: {
      capabilityVersion: 1,
      protocolVersion: 1,
      tools: ["get_training_history", "analyze_progress"],
      productReplay: false,
      nativeContinuation: true,
      cancelConfirmation: "process-exit",
      maxInputBytes: 1024,
      maxEvents: 10,
      maxEventBytes: 1024,
      accountEligibility: "not-required",
      quotaReservation: "not-required",
      dataDestination: "cli-provider",
    },
  };

  it("carries the server's version and executable path into the option", () => {
    const option = descriptorToOption(descriptor);
    expect(option.version).toBe("1.5.2");
    expect(option.executablePath).toBe("/opt/fit-trace/bin/pi");
  });

  it("does not invent evidence the server omitted", () => {
    const option = descriptorToOption({
      ...descriptor,
      version: undefined,
      executablePath: undefined,
    });
    expect(option.version).toBeUndefined();
    expect(option.executablePath).toBeUndefined();
    // The synthetic fallback used before discovery has no evidence either.
    const fallback = localPiOption(true);
    expect(fallback.version).toBeUndefined();
    expect(fallback.executablePath).toBeUndefined();
  });
});
