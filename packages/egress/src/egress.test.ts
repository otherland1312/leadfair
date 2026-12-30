// @relation(REQ-F-081, TST-041, scope=file)
// SSRF guard (shared by the badge providers and webhooks, SPEC-18 "SSRF security test").
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import fc from "fast-check";
import {
  checkUrl,
  egressFetch,
  EgressRefused,
  EgressTimeout,
  isBlockedAddress,
  parseV6,
  resolvePublic,
} from "./index.ts";

// @relation(REQ-F-081, TST-041, scope=range_start)
describe("address classification", () => {
  test("blocked: loopback, private, CGNAT, link-local/metadata, reserved, and every IPv6 form that reaches them", () => {
    const blocked = [
      "127.0.0.1",
      "127.255.255.254",
      "10.0.0.1",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.0.1",
      "169.254.169.254",
      "100.64.0.1",
      "100.127.255.255",
      "0.0.0.0",
      "0.1.2.3",
      "192.0.0.8",
      "192.0.2.1",
      "198.18.0.1",
      "198.51.100.7",
      "203.0.113.9",
      "224.0.0.1",
      "239.255.255.250",
      "240.0.0.1",
      "255.255.255.255",
      "192.88.99.1",
      "::",
      "::1",
      "0:0:0:0:0:0:0:1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::FFFF:A9FE:A9FE",
      "0:0:0:0:0:ffff:10.0.0.1",
      "::127.0.0.1",
      "::ffff:0:127.0.0.1",
      "fd00:ec2::254",
      "fc00::1",
      "fe80::1",
      "fe80::1%eth0",
      "febf::1",
      "fec0::1",
      "ff02::1",
      "64:ff9b::a9fe:a9fe",
      "64:ff9b:1::1",
      "2002:a9fe:a9fe::1",
      "2002:0808:0808::1",
      "2001::1",
      "2001:0:4136:e378::1",
      "2001:db8::1",
      "2001:10::1",
      "100::1",
      "4000::1",
      "not-an-ip",
      "1.2.3",
      "::ffff:999.0.0.1",
    ];
    for (const a of blocked) assert.equal(isBlockedAddress(a), true, a);
    const pub = [
      "8.8.8.8",
      "1.1.1.1",
      "93.184.216.34",
      "100.128.0.1",
      "172.32.0.1",
      "192.169.0.1",
      "2a00:1450:4001:80b::200e",
      "2606:4700:4700::1111",
      "::ffff:8.8.8.8",
      "2001:4860:4860::8888",
    ];
    for (const a of pub) assert.equal(isBlockedAddress(a), false, a);
  });

  test("parseV6 agrees with the URL parser on canonical forms (property)", () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 0, max: 0xffff }), { minLength: 8, maxLength: 8 }), (groups) => {
        const canon = new URL(`http://[${groups.map((g) => g.toString(16)).join(":")}]/`).hostname.slice(1, -1);
        assert.deepEqual(parseV6(canon), groups);
      }),
      { numRuns: 500 },
    );
  });

  test("any IPv4-mapped address is classified like its IPv4 address (property)", () => {
    fc.assert(
      fc.property(fc.ipV4(), (v4) => {
        const [a, b, c, d] = v4.split(".").map(Number) as [number, number, number, number];
        const hex = `::ffff:${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
        assert.equal(isBlockedAddress(hex), isBlockedAddress(v4), hex);
        assert.equal(isBlockedAddress(`::ffff:${v4}`), isBlockedAddress(v4));
      }),
      { numRuns: 1000 },
    );
  });
});
// @relation(REQ-F-081, TST-041, scope=range_end)

// @relation(REQ-F-081, TST-041, scope=range_start)
describe("URL checks", () => {
  test("scheme, credentials, internal names, literal addresses in every notation", () => {
    for (const u of [
      "http://example.com/",
      "ftp://example.com/",
      "https://user:pw@example.com/",
      "https://localhost/",
      "https://a.localhost/",
      "https://printer.local/",
      "https://metadata.google.internal/",
      "https://router.home.arpa/",
      "https://intranet/",
      "https://127.0.0.1/",
      "https://2130706433/",
      "https://0x7f000001/",
      "https://017700000001/",
      "https://127.1/",
      "https://[::1]/",
      "https://[::ffff:169.254.169.254]/",
      "not a url",
    ]) {
      assert.throws(() => checkUrl(u), EgressRefused, u);
    }
    assert.equal(checkUrl("https://hooks.example.com/x?y=1").hostname, "hooks.example.com");
    assert.equal(checkUrl("http://localhost:8080/x", { allowHttp: true, allowPrivate: true }).port, "8080");
    assert.throws(() => checkUrl("https://evil.example/x", { allowHosts: [".partner.example"] }), /allow-list/);
  });

  test("port allow-list: only the listed ports (default 443 for https), no port scanning of third parties", () => {
    const p = { allowPorts: [443, 8443] };
    assert.equal(checkUrl("https://hooks.example.com/x", p).hostname, "hooks.example.com");
    assert.equal(checkUrl("https://hooks.example.com:443/x", p).hostname, "hooks.example.com");
    assert.equal(checkUrl("https://hooks.example.com:8443/x", p).port, "8443");
    for (const u of [
      "https://hooks.example.com:22/",
      "https://hooks.example.com:8080/",
      "https://hooks.example.com:6379/",
      "https://hooks.example.com:80/",
    ])
      assert.throws(() => checkUrl(u, p), /port \d+ not allowed/, u);
  });

  test("resolvePublic: every resolved address must be public (one private answer is enough to refuse)", async () => {
    const lk = (addrs: string[]) => async () =>
      addrs.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
    assert.equal((await resolvePublic("x.example", { lookup: lk(["93.184.216.34"]) })).address, "93.184.216.34");
    await assert.rejects(resolvePublic("x.example", { lookup: lk(["93.184.216.34", "10.0.0.5"]) }), /not public/);
    await assert.rejects(resolvePublic("x.example", { lookup: lk(["::ffff:127.0.0.1"]) }), /not public/);
    await assert.rejects(resolvePublic("x.example", { lookup: lk([]) }), /does not resolve/);
    await assert.rejects(
      resolvePublic("x.example", {
        lookup: async () => Promise.reject(Object.assign(new Error("nx"), { code: "ENOTFOUND" })),
      }),
      /does not resolve/,
    );
  });
});
// @relation(REQ-F-081, TST-041, scope=range_end)

// @relation(REQ-F-081, TST-041, scope=range_start)
describe("egressFetch", () => {
  const serve = async (handler: http.RequestListener) => {
    const s = http.createServer(handler);
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    return { s, port: (s.address() as AddressInfo).port };
  };

  test("pins the connection to the checked address (the Host stays the name), never follows redirects", async () => {
    const seen: string[] = [];
    const { s, port } = await serve((req, res) => {
      seen.push(String(req.headers.host));
      res.writeHead(302, { location: "http://169.254.169.254/" }).end();
    });
    try {
      let lookups = 0;
      const f = egressFetch({
        allowHttp: true,
        allowPrivate: true,
        lookup: async () => (lookups++, [{ address: "127.0.0.1", family: 4 }]),
      });
      const r = await f(`http://hooks.example.test:${port}/x`, { method: "POST", body: "{}" });
      assert.equal(r.status, 302, "the 3xx is returned, not followed");
      assert.equal(r.address, "127.0.0.1");
      assert.equal(lookups, 1, "one resolution, then the pinned address");
      assert.deepEqual(seen, [`hooks.example.test:${port}`]);
    } finally {
      s.close();
    }
  });

  test("names that resolve to loopback are refused before any connection", async () => {
    let hit = false;
    const { s, port } = await serve((_q, res) => {
      hit = true;
      res.end();
    });
    try {
      await assert.rejects(egressFetch({ allowHttp: true })(`http://localhost:${port}/`), EgressRefused);
      await assert.rejects(
        egressFetch({ allowHttp: true, lookup: async () => [{ address: "127.0.0.1", family: 4 }] })(
          `http://rebind.example.test:${port}/`,
        ),
        /not public/,
      );
      assert.equal(hit, false);
    } finally {
      s.close();
    }
  });

  test("one total deadline covers a server that drips its answer; the body cap holds; readBody:false resolves on headers", async () => {
    const { s, port } = await serve((req, res) => {
      if (req.url === "/drip") {
        res.writeHead(200);
        const t = setInterval(() => res.write("x"), 50);
        res.on("close", () => clearInterval(t));
      } else if (req.url === "/big") res.end("y".repeat(10_000));
      else {
        res.writeHead(200); // headers, then a body that never ends
        res.flushHeaders();
        res.write("z".repeat(1000));
      }
    });
    try {
      const lab = { allowHttp: true, allowPrivate: true };
      const t0 = Date.now();
      await assert.rejects(egressFetch({ ...lab, timeoutMs: 300 })(`http://127.0.0.1:${port}/drip`), EgressTimeout);
      assert.ok(Date.now() - t0 < 1500, "total deadline, not an idle timeout");
      await assert.rejects(
        egressFetch({ ...lab, maxBytes: 1000 })(`http://127.0.0.1:${port}/big`),
        /larger than 1000 bytes/,
      );
      const r = await egressFetch({ ...lab, timeoutMs: 1000 })(`http://127.0.0.1:${port}/headers-only`, {
        readBody: false,
      });
      assert.equal(r.status, 200);
    } finally {
      s.closeAllConnections();
      s.close();
    }
  });
});
// @relation(REQ-F-081, TST-041, scope=range_end)
