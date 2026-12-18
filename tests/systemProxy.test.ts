import assert from "node:assert/strict";
import { test } from "node:test";

import {
  parseMacSystemProxy,
  resolveOutboundProxy,
} from "../packages/fit-trace-cli/src/systemProxy.ts";

test("explicit proxy env wins and parses a bare host:port", () => {
  const state = resolveOutboundProxy({
    env: { HTTPS_PROXY: "127.0.0.1:10808", NO_PROXY: "localhost, .example.test" },
    platform: "linux",
  });
  assert.equal(state.kind, "proxy");
  if (state.kind !== "proxy") return;
  assert.equal(state.proxy.protocol, "http:");
  assert.equal(state.proxy.host, "127.0.0.1");
  assert.equal(state.proxy.port, 10808);
  assert.deepEqual(state.proxy.bypass, ["localhost", ".example.test"]);
});

test("SOCKS and malformed proxy settings fail closed", () => {
  const socks = resolveOutboundProxy({ env: { HTTPS_PROXY: "socks5://127.0.0.1:1080" }, platform: "linux" });
  assert.equal(socks.kind, "unsupported");
  const malformed = resolveOutboundProxy({ env: { HTTPS_PROXY: "http://" }, platform: "linux" });
  assert.equal(malformed.kind, "unsupported");
  const badEscape = resolveOutboundProxy({
    env: { HTTPS_PROXY: "http://user%ZZ:pass@127.0.0.1:10808" },
    platform: "linux",
  });
  assert.equal(badEscape.kind, "unsupported");
});

test("macOS scutil output selects the HTTPS proxy and exposes its exceptions", () => {
  const state = parseMacSystemProxy(`<dictionary> {
  ExceptionsList : <array> {
    0 : 127.0.0.1
    1 : *.local
  }
  HTTPEnable : 0
  HTTPPort : 0
  HTTPSEnable : 1
  HTTPSPort : 10808
  HTTPSProxy : 127.0.0.1
  SOCKSEnable : 1
  SOCKSPort : 10808
  SOCKSProxy : 127.0.0.1
}`);
  assert.equal(state.kind, "proxy");
  if (state.kind !== "proxy") return;
  assert.equal(state.proxy.host, "127.0.0.1");
  assert.equal(state.proxy.port, 10808);
  assert.deepEqual(state.proxy.bypass, ["127.0.0.1", "*.local"]);
});

test("macOS enabled but incomplete proxy settings fail closed", () => {
  const state = parseMacSystemProxy(`<dictionary> {
  HTTPEnable : 0
  HTTPSEnable : 1
  SOCKSEnable : 0
}`);
  assert.equal(state.kind, "unsupported");
});

test("macOS proxy exceptions are lower-cased for matching", () => {
  const state = parseMacSystemProxy(`<dictionary> {
  ExceptionsList : <array> {
    0 : *.Example.COM
  }
  HTTPSEnable : 1
  HTTPSPort : 10808
  HTTPSProxy : 127.0.0.1
  SOCKSEnable : 0
}`);
  assert.equal(state.kind, "proxy");
  if (state.kind !== "proxy") return;
  assert.deepEqual(state.proxy.bypass, ["*.example.com"]);
});

test("macOS automatic proxy settings are unsupported without a manual proxy", () => {
  const state = parseMacSystemProxy(`<dictionary> {
  HTTPEnable : 0
  HTTPSEnable : 0
  ProxyAutoConfigEnable : 1
  ProxyAutoConfigURLString : http://example.test/proxy.pac
  SOCKSEnable : 0
}`);
  assert.equal(state.kind, "unsupported");
});

test("macOS SOCKS-only settings are unsupported instead of silently direct", () => {
  const state = parseMacSystemProxy(`<dictionary> {
  HTTPEnable : 0
  HTTPSEnable : 0
  SOCKSEnable : 1
  SOCKSPort : 10808
  SOCKSProxy : 127.0.0.1
}`);
  assert.equal(state.kind, "unsupported");
});
