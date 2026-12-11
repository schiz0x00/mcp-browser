// node:test runs each test file passed on the command line in its own child
// process by default (process-level test isolation), so this file does NOT
// inherit process.env.API_KEY from selftest.ts's process even though both
// run in the same `node --test` invocation. Must be set before importing
// ./browser (-> ./config), which validates eagerly at import time and
// process.exit(1)s on a missing/weak key — same pattern as selftest.ts.
import { scrubConfigEnv } from "./test-env";
scrubConfigEnv();
process.env.API_KEY = "selftest-dummy-key-do-not-use-in-prod-0000";

import test from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { BLOCKED_IPV4_RANGES, checkUrlAllowed } from "./browser";

function octet(min = 0, max = 255) {
  return fc.integer({ min, max });
}

// Mirrors the exact IPv4 ranges registered in browser.ts's BLOCKED_IPS
// (BlockList isn't exported, so this is a small, deliberate duplication —
// each range is a direct transcription, easy to audit against browser.ts).
const blockedIpv4 = fc
  .oneof(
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
  )
  .map(([a, b, c, d]) => `${a}.${b}.${c}.${d}`);

test("SSRF fuzz: any address inside a known-blocked IPv4 range is always rejected", () =>
  fc.assert(
    fc.asyncProperty(blockedIpv4, fc.integer({ min: 1, max: 65535 }), async (host, port) => {
      const result = await checkUrlAllowed(`http://${host}:${port}/`);
      assert.notEqual(result, null, `expected ${host}:${port} to be blocked, got allowed`);
    }),
    { numRuns: 1000 }
  ));

// The other side of the property: public space must stay ALLOWED, so a
// prefix typo that over-blocks (224.0.0.0/4 widening to /3, say) fails
// here instead of passing silently. Literal IPs need no DNS.
const publicIpv4 = fc
  .oneof(
    fc.tuple(fc.constant(1), octet(), octet(), octet()),
    fc.tuple(fc.constant(8), octet(), octet(), octet()),
    fc.tuple(fc.constant(45), octet(), octet(), octet()),
    fc.tuple(fc.constant(93), octet(), octet(), octet()),
    fc.tuple(fc.constant(141), octet(), octet(), octet()),
    fc.tuple(fc.constant(185), octet(), octet(), octet()),
    fc.tuple(fc.constant(193), octet(), octet(), octet()),
    fc.tuple(fc.constant(212), octet(), octet(), octet())
  )
  .map(([a, b, c, d]) => `${a}.${b}.${c}.${d}`);

test("SSRF fuzz: public IPv4 addresses are always allowed", () =>
  fc.assert(
    fc.asyncProperty(publicIpv4, fc.integer({ min: 1, max: 65535 }), async (host, port) => {
      const result = await checkUrlAllowed(`http://${host}:${port}/`);
      assert.equal(result, null, `expected ${host}:${port} to be allowed, got ${result}`);
    }),
    { numRuns: 1000 }
  ));

// Just-outside neighbours of every blocked IPv4 prefix (independent of
// the exported ranges): widening any prefix by even one bit over-blocks
// one of these and fails here, even though the generator above never
// produces those first octets.
test("SSRF: just-outside neighbours of every blocked IPv4 prefix stay allowed", async () => {
  for (const ip of [
    "1.0.0.0", // above 0.0.0.0/8
    "9.255.255.255",
    "11.0.0.0", // around 10.0.0.0/8
    "100.63.255.255",
    "100.128.0.0", // around 100.64.0.0/10 (a /9 widening blocks 100.128.0.0)
    "126.255.255.255",
    "128.0.0.0", // around 127.0.0.0/8
    "169.253.255.255",
    "169.255.0.0", // around 169.254.0.0/16
    "172.15.255.255",
    "172.32.0.0", // around 172.16.0.0/12 (a /11 widening blocks 172.32.0.0)
    "191.255.255.255",
    "192.0.1.0", // around 192.0.0.0/24
    "192.0.1.255",
    "192.0.3.0", // around 192.0.2.0/24
    "192.88.98.255",
    "192.88.100.0", // around 192.88.99.0/24
    "192.167.255.255",
    "192.169.0.0", // around 192.168.0.0/16
    "198.17.255.255",
    "198.20.0.0", // around 198.18.0.0/15
    "198.51.99.255",
    "198.51.101.0", // around 198.51.100.0/24
    "203.0.112.255",
    "203.0.114.0", // around 203.0.113.0/24
    "223.255.255.255", // below 224.0.0.0/4
  ]) {
    const result = await checkUrlAllowed(`http://${ip}/`);
    assert.equal(result, null, `expected neighbour ${ip} allowed, got ${result}`);
  }
  // And the first/last address of every ACTUAL registered range (the
  // exported list the BlockList is built from) is blocked — a
  // registration typo that drops or narrows a range fails here.
  const toInt = (ip: string): bigint =>
    ip.split(".").reduce<bigint>((acc, part) => (acc << 8n) | BigInt(part as string), 0n);
  const toIp = (n: bigint): string => [24, 16, 8, 0].map((shift) => String((n >> BigInt(shift)) & 0xffn)).join(".");
  for (const [addr, prefix] of BLOCKED_IPV4_RANGES) {
    const first = toInt(addr);
    const last = first + (1n << BigInt(32 - prefix)) - 1n;
    for (const ip of [toIp(first), toIp(last)]) {
      const result = await checkUrlAllowed(`http://${ip}/`);
      assert.notEqual(result, null, `expected ${ip} (${addr}/${prefix} boundary) blocked`);
    }
  }
});

test("SSRF: every blocked IPv6 prefix blocks its first/last addresses, neighbours pass", async () => {
  // [first, last] inside each blocked prefix registered in browser.ts,
  // spelled out so a prefix-length typo moves a boundary and fails here.
  const blockedBounds: [string, string][] = [
    ["::", "::ffff:ffff"], // ::/96 (also covers ::1)
    ["64:ff9b:1::", "64:ff9b:1:ffff:ffff:ffff:ffff:ffff"], // local-use NAT64 /48
    ["100::", "100::ffff:ffff:ffff:ffff"], // discard-only /64
    ["2001::", "2001:0:ffff:ffff:ffff:ffff:ffff:ffff"], // Teredo /32
    ["2001:2::", "2001:2:0:ffff:ffff:ffff:ffff:ffff"], // benchmarking /48
    ["2001:10::", "2001:1f:ffff:ffff:ffff:ffff:ffff:ffff"], // ORCHID (deprecated) /28
    ["2001:20::", "2001:2f:ffff:ffff:ffff:ffff:ffff:ffff"], // ORCHIDv2 /28
    ["2001:db8::", "2001:db8:ffff:ffff:ffff:ffff:ffff:ffff"], // documentation /32
    ["3fff::", "3fff:0fff:ffff:ffff:ffff:ffff:ffff:ffff"], // documentation /20
    ["5f00::", "5f00:ffff:ffff:ffff:ffff:ffff:ffff:ffff"], // SRv6 SIDs /16
    ["fc00::", "fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff"], // unique-local /7
    ["fec0::", "feff:ffff:ffff:ffff:ffff:ffff:ffff:ffff"], // site-local /10
    ["fe80::", "febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff"], // link-local /10
    ["ff00::", "ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff"], // multicast /8
  ];
  for (const [first, last] of blockedBounds) {
    for (const ip of [first, last]) {
      const result = await checkUrlAllowed(`http://[${ip}]/`);
      assert.notEqual(result, null, `expected [${ip}] blocked, got allowed`);
    }
  }
  // Just outside those prefixes (in allowed space, not inside another
  // blocked prefix) must pass.
  for (const ip of [
    "64:ff9b:2::1", // above the local-use NAT64 /48
    "100:0:0:1::1", // above discard-only /64
    "2001:1::1", // above Teredo /32
    "2001:2:1::1", // above benchmarking /48
    "2001:f::1", // below ORCHID /28
    "2001:30::1", // above ORCHIDv2 /28
    "2001:db9::1", // above documentation /32
    "3ffe::1", // below documentation /20
    "4000::1", // above documentation /20
    "5eff:ffff::1", // below SRv6 /16
    "5f01::1", // above SRv6 /16
    "fbff:ffff::1", // below unique-local /7
    "fe00::1", // the gap between unique-local and site-local
    "fe7f:ffff::1", // below link-local /10
    "2606:4700:4700::1111",
  ]) {
    const result = await checkUrlAllowed(`http://[${ip}]/`);
    assert.equal(result, null, `expected [${ip}] allowed, got ${result}`);
  }
  // NAT64/6to4 embed an IPv4 address: judge the embedded one.
  assert.notEqual(await checkUrlAllowed("http://[64:ff9b::a00:1]/"), null, "NAT64 embedding 10.0.0.1");
  assert.equal(await checkUrlAllowed("http://[64:ff9b::808:808]/"), null, "NAT64 embedding 8.8.8.8");
  assert.notEqual(await checkUrlAllowed("http://[2002:a00:1::1]/"), null, "6to4 embedding 10.0.0.1");
  assert.equal(await checkUrlAllowed("http://[2002:808:808::1]/"), null, "6to4 embedding 8.8.8.8");
  // IPv4-translated ::ffff:0:0/96 likewise judged by the embedded IPv4.
  assert.notEqual(await checkUrlAllowed("http://[::ffff:0:a00:1]/"), null, "translated embedding 10.0.0.1");
  assert.equal(await checkUrlAllowed("http://[::ffff:0:808:808]/"), null, "translated embedding 8.8.8.8");
});

test("SSRF: private/loopback/link-local/metadata IPs are always blocked", async () => {
  const privates = [
    "127.0.0.1",
    "10.0.0.1",
    "10.255.255.255",
    "169.254.169.254",
    "192.168.1.1",
    "172.16.0.1",
    "172.31.255.255",
    "100.64.0.1",
    "::1",
    "fe80::1",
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
