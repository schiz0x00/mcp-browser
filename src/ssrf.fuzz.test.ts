// node:test runs each test file passed on the command line in its own child
// process by default (process-level test isolation), so this file does NOT
// inherit process.env.API_KEY from selftest.ts's process even though both
// run in the same `node --test` invocation. Must be set before importing
// ./browser (-> ./config), which validates eagerly at import time and
// process.exit(1)s on a missing/weak key — same pattern as selftest.ts.
process.env.API_KEY = "selftest-dummy-key-do-not-use-in-prod-0000";

import test from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { checkUrlAllowed } from "./browser";

function octet(min = 0, max = 255) {
  return fc.integer({ min, max });
}

// Mirrors the exact IPv4 ranges registered in browser.ts's BLOCKED_IPS
// (BlockList isn't exported, so this is a small, deliberate duplication —
// each range is a direct transcription, easy to audit against browser.ts).
const blockedIpv4 = fc.oneof(
  fc.tuple(fc.constant(0), octet(), octet(), octet()), // 0.0.0.0/8
  fc.tuple(fc.constant(10), octet(), octet(), octet()), // 10.0.0.0/8
  fc.tuple(fc.constant(100), octet(64, 127), octet(), octet()), // 100.64.0.0/10
  fc.tuple(fc.constant(127), octet(), octet(), octet()), // 127.0.0.0/8
  fc.tuple(fc.constant(169), fc.constant(254), octet(), octet()), // 169.254.0.0/16
  fc.tuple(fc.constant(172), octet(16, 31), octet(), octet()), // 172.16.0.0/12
  fc.tuple(fc.constant(192), fc.constant(0), fc.constant(0), octet()), // 192.0.0.0/24
  fc.tuple(fc.constant(192), fc.constant(0), fc.constant(2), octet()), // 192.0.2.0/24
  fc.tuple(fc.constant(192), fc.constant(88), fc.constant(99), octet()), // 192.88.99.0/24
  fc.tuple(fc.constant(192), fc.constant(168), octet(), octet()), // 192.168.0.0/16
  fc.tuple(fc.constant(198), octet(18, 19), octet(), octet()), // 198.18.0.0/15
  fc.tuple(fc.constant(198), fc.constant(51), fc.constant(100), octet()), // 198.51.100.0/24
  fc.tuple(fc.constant(203), fc.constant(0), fc.constant(113), octet()), // 203.0.113.0/24
  fc.tuple(octet(224, 239), octet(), octet(), octet()), // 224.0.0.0/4
  fc.tuple(octet(240, 255), octet(), octet(), octet()) // 240.0.0.0/4
).map(([a, b, c, d]) => `${a}.${b}.${c}.${d}`);

test("SSRF fuzz: any address inside a known-blocked IPv4 range is always rejected", () =>
  fc.assert(
    fc.asyncProperty(blockedIpv4, fc.integer({ min: 1, max: 65535 }), async (host, port) => {
      const result = await checkUrlAllowed(`http://${host}:${port}/`);
      assert.notEqual(result, null, `expected ${host}:${port} to be blocked, got allowed`);
    }),
    { numRuns: 1000 }
  ));

test("SSRF: private/loopback/link-local/metadata IPs are always blocked", async () => {
  const privates = [
    "127.0.0.1", "10.0.0.1", "10.255.255.255", "169.254.169.254",
    "192.168.1.1", "172.16.0.1", "172.31.255.255", "100.64.0.1",
    "::1", "fe80::1",
  ];
  for (const ip of privates) {
    const host = ip.includes(":") ? `[${ip}]` : ip;
    const result = await checkUrlAllowed(`http://${host}/`);
    assert.notEqual(result, null, `expected ${ip} to be blocked, got null (allowed)`);
  }
});

test("SSRF: non-http schemes are always rejected", async () => {
  const schemes = ["file:", "javascript:", "data:", "ftp:", "ws:", "wss:", "gopher:"];
  for (const s of schemes) {
    const result = await checkUrlAllowed(`${s}//127.0.0.1/`);
    assert.notEqual(result, null, `expected scheme ${s} to be rejected`);
  }
});
