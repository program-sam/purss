import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { brotliCompressSync, constants, deflateSync, gzipSync } from "node:zlib";
import { server } from "@purss/translations/server";
import { boundLookup, HARD_STREAM_BYTES, MAX_URL_LENGTH, resolveDestination, safeFetch, USER_AGENT, userAgentFor, WIKIMEDIA_USER_AGENT } from "./safe-fetch.ts";
import type { Resolver } from "./safe-fetch.ts";
import { allowLoopback, send, startServer } from "./testing.ts";

const copy = server.sources.connectors;

const neverResolve: Resolver = async () => {
  throw new Error("DNS must not be consulted for this input");
};

test("literal and spelled-out private addresses are blocked without any DNS or network use", async () => {
  const blocked = [
    "http://127.0.0.1/",
    "http://2130706433/", // decimal spelling of 127.0.0.1
    "http://0177.0.0.1/", // octal
    "http://0x7f.0.0.1/", // hex
    "http://127.1/", // short form
    "http://017700000001/",
    "http://0/",
    "http://0.0.0.0/",
    "http://10.1.2.3/",
    "http://172.16.0.1:8080/",
    "http://192.168.1.1/",
    "http://169.254.169.254/latest/meta-data/",
    "http://100.100.100.200/",
    "http://168.63.129.16/",
    "http://[::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:7f00:1]/",
    "http://[::ffff:169.254.169.254]/latest/meta-data/",
    "http://[64:ff9b::7f00:1]/",
    "http://[fe80::1]/",
    "http://[fd00:ec2::254]/",
    "http://[2002:7f00:1::]/",
    "http://localhost/",
    "http://localhost:8946/",
    "http://LOCALHOST./",
    "http://foo.localhost/",
    "http://router.local/",
    "http://metadata.google.internal/",
    "http://freshrss/",
    "http://intranet:8080/",
  ];
  for (const url of blocked) {
    const result = await safeFetch(url, { resolver: neverResolve, timeoutMs: 3000 });
    assert.equal(result.ok, false, url);
    if (!result.ok) assert.equal(result.reason, "blocked", `${url}: ${result.reason} ${result.detail}`);
  }
});

test("non-web schemes, credentials and service ports are refused", async () => {
  for (const url of ["ftp://example.com/feed", "file:///etc/passwd", "gopher://example.com/", "javascript:alert(1)", "data:text/plain,hi", "not a url", ""]) {
    const result = await safeFetch(url, { resolver: neverResolve });
    assert.equal(result.ok, false, url);
    if (!result.ok) assert.equal(result.reason, "invalid", url);
  }
  for (const url of ["http://user:pass@example.com/", "https://token@example.com/feed"]) {
    const result = await safeFetch(url, { resolver: neverResolve });
    assert.equal(result.ok, false, url);
    if (!result.ok) {
      assert.equal(result.reason, "invalid", url);
      assert.equal(result.message, copy.address.hasLogin);
    }
  }
  for (const url of ["http://example.com:22/", "https://example.com:6379/", "http://example.com:25/"]) {
    const result = await safeFetch(url, { resolver: neverResolve });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, "blocked", url);
  }
});

test("a name that resolves to a private address is blocked, and a mixed answer rejects the whole name", async () => {
  for (const answer of [["10.0.0.5"], ["127.0.0.1"], ["169.254.169.254"], ["::1"], ["::ffff:10.0.0.1"], ["8.8.8.8", "127.0.0.1"], ["2606:4700:4700::1111", "fd00::1"]]) {
    const result = await safeFetch("http://feeds.example/rss", { resolver: async () => answer });
    assert.equal(result.ok, false, answer.join());
    if (!result.ok) assert.equal(result.reason, "blocked", answer.join());
  }
});

test("unresolvable and empty DNS answers are 'unreachable'", async () => {
  const gone = await safeFetch("http://nope.example/rss", {
    resolver: async () => {
      throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
    },
  });
  assert.ok(!gone.ok && gone.reason === "unreachable");
  const empty = await safeFetch("http://nope.example/rss", { resolver: async () => [] });
  assert.ok(!empty.ok && empty.reason === "unreachable");
});

test("DNS that hangs hits the resolve timeout", async () => {
  const result = await safeFetch("http://slow.example/", { resolver: () => new Promise(() => {}), phaseTimeoutsMs: { resolveMs: 100 } });
  assert.ok(!result.ok);
  assert.equal(result.reason, "timeout");
});

test("the connection is bound to the validated address: a rebinding resolver is consulted once", async () => {
  const server = await startServer((_req, res) => send(res, 200, "text/plain", "ok"));
  let calls = 0;
  const resolver: Resolver = async () => {
    calls++;
    return calls === 1 ? ["127.0.0.1"] : ["10.0.0.1"]; // the second answer would be the attack
  };
  try {
    const result = await safeFetch(`http://rebind.example:${server.port}/`, { resolver, testAllowAddress: allowLoopback });
    assert.ok(result.ok, JSON.stringify(result));
    assert.equal(result.response.body.toString(), "ok");
    assert.equal(result.response.remoteAddress, "127.0.0.1");
    assert.equal(calls, 1);
    assert.equal(server.requests[0]?.headers.host, `rebind.example:${server.port}`);
  } finally {
    await server.close();
  }
});

test("a mixed loopback answer is rejected even when one address is allowed for tests", async () => {
  const server = await startServer((_req, res) => send(res, 200, "text/plain", "ok"));
  try {
    const result = await safeFetch(`http://rebind.example:${server.port}/`, { resolver: async () => ["127.0.0.1", "127.0.0.2"], testAllowAddress: allowLoopback });
    assert.ok(!result.ok);
    assert.equal(result.reason, "blocked");
    assert.equal(server.requests.length, 0);
  } finally {
    await server.close();
  }
});

test("boundLookup only ever answers with the validated addresses", () => {
  const lookup = boundLookup([
    { address: "203.0.113.9", family: 4 },
    { address: "2606:4700::1", family: 6 },
  ]) as unknown as (host: string, options: object, cb: (...args: unknown[]) => void) => void;
  let all: unknown;
  lookup("anything.example", { all: true }, (_e, list) => (all = list));
  assert.deepEqual(all, [
    { address: "203.0.113.9", family: 4 },
    { address: "2606:4700::1", family: 6 },
  ]);
  let single: unknown[] = [];
  lookup("evil.example", { family: 6 }, (...args) => (single = args));
  assert.deepEqual(single, [null, "2606:4700::1", 6]);
  let err: unknown;
  lookup("x.example", { family: 4, all: false }, (e) => (err = e));
  assert.equal(err, null);
});

test("redirects are followed manually and each hop is re-validated: redirect to loopback, metadata and local names", async () => {
  for (const target of ["http://127.0.0.2:1234/secret", "http://169.254.169.254/latest/meta-data/", "http://[::1]:8080/", "http://localhost:9999/x", "http://10.0.0.1/", "ftp://example.com/x", "file:///etc/passwd"]) {
    const server = await startServer((_req, res) => send(res, 302, "text/plain", "", { location: target }));
    try {
      const result = await safeFetch(server.url, { testAllowAddress: allowLoopback });
      assert.ok(!result.ok, target);
      assert.equal(result.reason, "blocked", `${target}: ${result.detail}`);
    } finally {
      await server.close();
    }
  }
});

test("a redirect that points at a name resolving to loopback is blocked after resolution", async () => {
  const server = await startServer((_req, res) => send(res, 301, "text/plain", "", { location: "http://later.example/feed" }));
  try {
    const result = await safeFetch(server.url, { testAllowAddress: allowLoopback, resolver: async () => ["127.0.0.2"] });
    assert.ok(!result.ok);
    assert.equal(result.reason, "blocked");
  } finally {
    await server.close();
  }
});

test("redirect chains: up to five hops work, six fail, loops fail, relative locations resolve", async () => {
  const server = await startServer((req, res) => {
    const m = /^\/hop(\d+)$/.exec(req.url ?? "");
    if (m) {
      const n = Number(m[1]);
      if (n >= Number(req.headers["x-stop-at"] ?? 99)) return send(res, 200, "text/plain", `done at ${n}`);
      return send(res, 302, "text/plain", "", { location: `/hop${n + 1}` });
    }
    if (req.url === "/loop") return send(res, 302, "text/plain", "", { location: "/loop" });
    send(res, 404, "text/plain", "nope");
  });
  try {
    const five = await safeFetch(`${server.url}/hop0`, { testAllowAddress: allowLoopback, headers: { "x-stop-at": "5" } });
    assert.ok(five.ok);
    assert.equal(five.response.body.toString(), "done at 5");
    assert.equal(five.response.redirects.length, 5);
    assert.ok(five.response.url.endsWith("/hop5"));
    const six = await safeFetch(`${server.url}/hop0`, { testAllowAddress: allowLoopback, headers: { "x-stop-at": "6" } });
    assert.ok(!six.ok);
    assert.equal(six.reason, "invalid");
    const loop = await safeFetch(`${server.url}/loop`, { testAllowAddress: allowLoopback });
    assert.ok(!loop.ok);
    assert.equal(loop.reason, "invalid");
  } finally {
    await server.close();
  }
});

test("credential headers go to the first hop only, and the generic User-Agent is sent on every hop", async () => {
  const server = await startServer((req, res) => {
    if (req.url === "/start") return send(res, 302, "text/plain", "", { location: "/final" });
    send(res, 200, "text/plain", "x");
  });
  try {
    const result = await safeFetch(`${server.url}/start`, {
      testAllowAddress: allowLoopback,
      headers: { authorization: "Bearer topsecret", cookie: "session=abc", "x-custom": "kept" },
    });
    assert.ok(result.ok);
    const [first, second] = server.requests;
    assert.equal(first?.headers.authorization, "Bearer topsecret");
    assert.equal(second?.headers.authorization, undefined);
    assert.equal(second?.headers.cookie, undefined);
    assert.equal(second?.headers["x-custom"], "kept");
    assert.equal(second?.headers["user-agent"], USER_AGENT);
    assert.equal(second?.headers.referer, undefined);
  } finally {
    await server.close();
  }
});

test("Wikimedia's sites get a User-Agent that names the project's website, as their API rules ask; every other host the generic one", async () => {
  for (const host of ["www.wikidata.org", "wikidata.org", "en.wikipedia.org", "WWW.WIKIDATA.ORG.", "upload.wikimedia.org"]) assert.equal(userAgentFor(host), WIKIMEDIA_USER_AGENT, host);
  for (const host of ["example.org", "notwikidata.org", "wikidata.org.evil.example", "purss.app"]) assert.equal(userAgentFor(host), USER_AGENT, host);
  const server = await startServer((_req, res) => send(res, 200, "text/plain", "ok"));
  try {
    const sent = async (host: string) => {
      const before = server.requests.length;
      const r = await safeFetch(`http://${host}:${server.port}/`, { resolver: async () => ["127.0.0.1"], testAllowAddress: allowLoopback });
      assert.ok(r.ok, host);
      return String(server.requests[before]!.headers["user-agent"]);
    };
    const wikimedia = await sent("www.wikidata.org");
    const other = await sent("example.org");
    assert.notEqual(wikimedia, other);
    assert.match(wikimedia, /https:\/\/purss\.app/, "the request names the project's website");
    assert.doesNotMatch(`${wikimedia} ${other}`, /sam|@|home/i, "neither names a person or an installation");
  } finally {
    await server.close();
  }
});

test("a POST sends its body under the same rules and never follows a redirect", async () => {
  const bodies: string[] = [];
  const server = await startServer((req, res) => {
    let data = "";
    req.on("data", (c: Buffer) => { data += c.toString(); });
    req.on("end", () => {
      bodies.push(`${req.method} ${req.headers["content-type"]} ${data}`);
      if (req.url === "/moved") return send(res, 307, "text/plain", "", { location: "/final" });
      send(res, 202, "application/json", "{\"ok\":true}");
    });
  });
  try {
    const ok = await safeFetch(`${server.url}/notify`, { testAllowAddress: allowLoopback, post: { body: "{\"handle\":\"x\"}", contentType: "application/json" } });
    assert.ok(ok.ok);
    assert.equal(ok.response.status, 202);
    assert.deepEqual(bodies, ['POST application/json {"handle":"x"}']);
    const moved = await safeFetch(`${server.url}/moved`, { testAllowAddress: allowLoopback, post: { body: "{}", contentType: "application/json" } });
    assert.equal(moved.ok, false);
    if (!moved.ok) assert.equal(moved.reason, "invalid");
    assert.equal(server.requests.length, 2, "the redirect target was never asked");
    const blocked = await safeFetch("http://127.0.0.1:9/notify", { post: { body: "{}", contentType: "application/json" } });
    assert.equal(blocked.ok, false);
    if (!blocked.ok) assert.equal(blocked.reason, "blocked");
  } finally {
    await server.close();
  }
});

test("HTTP error statuses are returned as responses, not failures", async () => {
  const server = await startServer((_req, res) => send(res, 404, "text/html", "<p>gone</p>"));
  try {
    const result = await safeFetch(server.url, { testAllowAddress: allowLoopback });
    assert.ok(result.ok);
    assert.equal(result.response.status, 404);
    assert.equal(result.response.mediaType, "text/html");
  } finally {
    await server.close();
  }
});

test("oversize bodies are cut off: declared length, chunked and compressed", async () => {
  const big = Buffer.alloc(5 * 1024 * 1024, 97);
  const server = await startServer((req, res) => {
    if (req.url === "/declared") return send(res, 200, "text/plain", big);
    if (req.url === "/chunked") {
      res.writeHead(200, { "content-type": "text/plain" });
      const timer = setInterval(() => res.write(Buffer.alloc(256 * 1024, 98)), 5);
      res.on("close", () => clearInterval(timer));
      return;
    }
    send(res, 200, "text/plain", "small");
  });
  try {
    const declared = await safeFetch(`${server.url}/declared`, { testAllowAddress: allowLoopback, maxBytes: 1024 * 1024 });
    assert.ok(!declared.ok);
    assert.equal(declared.reason, "toolarge");
    const chunked = await safeFetch(`${server.url}/chunked`, { testAllowAddress: allowLoopback, maxBytes: 1024 * 1024 });
    assert.ok(!chunked.ok);
    assert.equal(chunked.reason, "toolarge");
    const fine = await safeFetch(`${server.url}/small`, { testAllowAddress: allowLoopback, maxBytes: 1024 * 1024 });
    assert.ok(fine.ok);
  } finally {
    await server.close();
  }
});

test("allowPartial returns the start of an oversized body, flagged, for previews", async () => {
  const big = Buffer.alloc(3 * 1024 * 1024, 97);
  const server = await startServer((req, res) => {
    if (req.url === "/gz") return send(res, 200, "text/plain", gzipSync(big), { "content-encoding": "gzip" });
    send(res, 200, "text/plain", big);
  });
  try {
    for (const path of ["/plain", "/gz"]) {
      const r = await safeFetch(`${server.url}${path}`, { testAllowAddress: allowLoopback, maxBytes: 100_000, allowPartial: true });
      assert.ok(r.ok, path);
      assert.equal(r.response.truncated, true);
      assert.equal(r.response.body.length, 100_000);
      assert.equal(r.response.body[0], 97);
    }
    const small = await safeFetch(`${server.url}/small-ok`, { testAllowAddress: allowLoopback, maxBytes: 10 * 1024 * 1024, allowPartial: true });
    assert.ok(small.ok);
    assert.equal(small.response.truncated, false);
    assert.equal(small.response.bytes, big.length);
    const strict = await safeFetch(`${server.url}/plain`, { testAllowAddress: allowLoopback, maxBytes: 100_000 });
    assert.ok(!strict.ok && strict.reason === "toolarge", "without the option oversize is still a failure");
  } finally {
    await server.close();
  }
});

test("a sink reads a body as a stream without holding it, and can stop the download", async () => {
  const big = Buffer.alloc(6 * 1024 * 1024, 97);
  let wrote = 0;
  const server = await startServer((req, res) => {
    if (req.url === "/gz") return send(res, 200, "text/plain", gzipSync(big), { "content-encoding": "gzip" });
    if (req.url === "/missing") return send(res, 404, "text/plain", "x".repeat(200_000));
    if (req.url === "/declared") return send(res, 200, "text/plain", big, { "content-length": String(big.length) });
    if (req.url === "/endless") {
      res.writeHead(200, { "content-type": "text/plain" });
      const timer = setInterval(() => { wrote += 65536; if (!res.write(Buffer.alloc(65536, 98))) return; }, 1);
      res.on("close", () => clearInterval(timer));
      return;
    }
    send(res, 200, "text/plain", big);
  });
  try {
    for (const path of ["/plain", "/gz"]) {
      let seen = 0;
      const r = await safeFetch(`${server.url}${path}`, { testAllowAddress: allowLoopback, maxBytes: 8 * 1024 * 1024, sink: (c) => { seen += c.length; } });
      assert.ok(r.ok, path);
      assert.equal(seen, big.length, "the sink got every byte, decompressed");
      assert.equal(r.response.body.length, 0, "nothing is buffered");
      assert.equal(r.response.bytes, 0);
      assert.equal(r.response.truncated, false);
    }
    // A body longer than the ceiling fails as too large; a plain declared length fails before anything is read.
    let seen = 0;
    const over = await safeFetch(`${server.url}/gz`, { testAllowAddress: allowLoopback, maxBytes: 1024 * 1024, sink: (c) => { seen += c.length; } });
    assert.ok(!over.ok && over.reason === "toolarge");
    assert.ok(seen <= 1024 * 1024, "the sink never gets more than the ceiling");
    seen = 0;
    const declared = await safeFetch(`${server.url}/declared`, { testAllowAddress: allowLoopback, maxBytes: 1024 * 1024, sink: (c) => { seen += c.length; } });
    assert.ok(!declared.ok && declared.reason === "toolarge");
    assert.equal(seen, 0);
    // The sink stopping is not a failure, and the rest is not downloaded (an endless body ends).
    let got = 0;
    const stopped = await safeFetch(`${server.url}/endless`, { testAllowAddress: allowLoopback, maxBytes: 64 * 1024 * 1024, timeoutMs: 10_000, sink: (c) => { got += c.length; return got >= 200_000 ? "stop" : undefined; } });
    assert.ok(stopped.ok);
    assert.equal(stopped.response.truncated, true);
    assert.ok(got >= 200_000 && got < 2_000_000, `stopped soon after enough (${got})`);
    // An error answer never reaches the sink; its start comes back as the body.
    let touched = false;
    const missing = await safeFetch(`${server.url}/missing`, { testAllowAddress: allowLoopback, maxBytes: 8 * 1024 * 1024, sink: () => { touched = true; } });
    assert.ok(missing.ok && missing.response.status === 404);
    assert.equal(touched, false);
    assert.equal(missing.response.body.length, 64 * 1024);
    assert.equal(missing.response.truncated, true);
  } finally {
    await server.close();
  }
});

test("a sink may be given a body that declares more than the ceiling: only the bytes that arrive are bounded, and every other rule holds", async () => {
  const server = await startServer((req, res) => {
    if (req.url === "/start") return send(res, 302, "text/plain", "", { location: "http://169.254.169.254/latest/" });
    if (req.url === "/missing") return send(res, 404, "text/plain", "x".repeat(200_000), { "content-length": "200000" });
    // Declares more than any transfer may be and sends some of it (or all of what the ceiling lets through, and more): the publisher goes on while the reader decides.
    res.writeHead(200, { "content-type": "text/plain", "content-length": String(HARD_STREAM_BYTES + 5 * 1024 * 1024) });
    const timer = setInterval(() => res.write(Buffer.alloc(65536, 98)), 1);
    res.on("close", () => clearInterval(timer));
  });
  try {
    const url = `${server.url}/declared`;
    // Refused for its declared length without the option, as before; nothing is read.
    let seen = 0;
    const refused = await safeFetch(url, { testAllowAddress: allowLoopback, maxBytes: HARD_STREAM_BYTES, sink: (c) => { seen += c.length; } });
    assert.ok(!refused.ok && refused.reason === "toolarge");
    assert.equal(seen, 0);
    // With it, a sink that stops once it has what it needs is not a failure, and the rest is not downloaded.
    const stopped = await safeFetch(url, { testAllowAddress: allowLoopback, maxBytes: HARD_STREAM_BYTES, timeoutMs: 10_000, streamPastDeclaredLength: true, sink: (c) => { seen += c.length; return seen >= 200_000 ? "stop" : undefined; } });
    assert.ok(stopped.ok);
    assert.equal(stopped.response.truncated, true);
    assert.ok(seen >= 200_000 && seen < 2_000_000, `stopped soon after enough (${seen})`);
    // A sink that never stops is still held to the ceiling by the bytes that arrive: the declared length changes nothing about that.
    seen = 0;
    const endless = await safeFetch(url, { testAllowAddress: allowLoopback, maxBytes: 1024 * 1024, timeoutMs: 10_000, streamPastDeclaredLength: true, sink: (c) => { seen += c.length; } });
    assert.ok(!endless.ok && endless.reason === "toolarge");
    assert.ok(seen <= 1024 * 1024, `the sink never gets more than the ceiling (${seen})`);
    // Only a sink gets it: a body that is held whole is still refused for its declared length.
    const held = await safeFetch(url, { testAllowAddress: allowLoopback, maxBytes: 1024 * 1024, streamPastDeclaredLength: true });
    assert.ok(!held.ok && held.reason === "toolarge");
    // Address and redirect rules are untouched, and an error answer is still its short buffered body.
    let heard = false;
    const hop = await safeFetch(`${server.url}/start`, { testAllowAddress: (ip) => ip === "127.0.0.1", resolver: async () => ["127.0.0.1"], streamPastDeclaredLength: true, sink: () => { heard = true; } });
    assert.ok(!hop.ok && hop.reason === "blocked");
    const direct = await safeFetch("http://10.0.0.5/feed", { resolver: neverResolve, streamPastDeclaredLength: true, sink: () => { heard = true; } });
    assert.ok(!direct.ok && direct.reason === "blocked");
    const missing = await safeFetch(`${server.url}/missing`, { testAllowAddress: allowLoopback, maxBytes: 1024 * 1024, streamPastDeclaredLength: true, sink: () => { heard = true; } });
    assert.ok(missing.ok && missing.response.status === 404 && missing.response.body.length === 64 * 1024);
    assert.equal(heard, false);
  } finally {
    await server.close();
  }
});

test("a sink's address rules are the ordinary ones: a redirect to a private address is refused, and the sink hears nothing", async () => {
  const server = await startServer((req, res) => {
    if (req.url === "/start") return send(res, 302, "text/plain", "", { location: "http://169.254.169.254/latest/" });
    send(res, 200, "text/plain", "hello");
  });
  try {
    let heard = false;
    const r = await safeFetch(`${server.url}/start`, { testAllowAddress: (ip) => ip === "127.0.0.1", resolver: async () => ["127.0.0.1"], sink: () => { heard = true; } });
    assert.ok(!r.ok && r.reason === "blocked");
    assert.equal(heard, false);
    const direct = await safeFetch("http://10.0.0.5/feed", { resolver: neverResolve, sink: () => { heard = true; } });
    assert.ok(!direct.ok && direct.reason === "blocked");
  } finally {
    await server.close();
  }
});

test("decompression bombs are stopped by the decoded-size cap, quickly", async () => {
  const zeros = Buffer.alloc(48 * 1024 * 1024);
  const gz = gzipSync(zeros, { level: 9 });
  const df = deflateSync(zeros, { level: 9 });
  const br = brotliCompressSync(zeros, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } });
  assert.ok(gz.length < 1024 * 1024, "fixture should be small on the wire");
  const server = await startServer((req, res) => {
    const enc = req.url === "/gz" ? "gzip" : req.url === "/df" ? "deflate" : "br";
    const body = enc === "gzip" ? gz : enc === "deflate" ? df : br;
    send(res, 200, "text/html", body, { "content-encoding": enc });
  });
  try {
    for (const path of ["/gz", "/df", "/br"]) {
      const started = Date.now();
      const result = await safeFetch(`${server.url}${path}`, { testAllowAddress: allowLoopback, maxBytes: 1024 * 1024 });
      assert.ok(!result.ok, path);
      assert.equal(result.reason, "toolarge", `${path}: ${result.detail}`);
      assert.ok(Date.now() - started < 30_000, `${path} took ${Date.now() - started}ms`);
    }
  } finally {
    await server.close();
  }
});

test("compressed responses are decoded; corrupt and unknown encodings are refused", async () => {
  const text = "<rss>".padEnd(50_000, "x");
  const server = await startServer((req, res) => {
    if (req.url === "/gz") return send(res, 200, "application/xml", gzipSync(text), { "content-encoding": "gzip" });
    if (req.url === "/br") return send(res, 200, "application/xml", brotliCompressSync(text), { "content-encoding": "br" });
    if (req.url === "/chain") return send(res, 200, "application/xml", gzipSync(deflateSync(text)), { "content-encoding": "deflate, gzip" });
    if (req.url === "/corrupt") return send(res, 200, "application/xml", Buffer.from("this is not gzip data at all"), { "content-encoding": "gzip" });
    if (req.url === "/truncated") return send(res, 200, "application/xml", gzipSync(text).subarray(0, 40), { "content-encoding": "gzip" });
    send(res, 200, "application/xml", "plain", { "content-encoding": "compress" });
  });
  try {
    for (const path of ["/gz", "/br", "/chain"]) {
      const r = await safeFetch(`${server.url}${path}`, { testAllowAddress: allowLoopback });
      assert.ok(r.ok, path);
      assert.equal(r.response.body.toString(), text, path);
    }
    for (const path of ["/corrupt", "/truncated", "/unknown"]) {
      const r = await safeFetch(`${server.url}${path}`, { testAllowAddress: allowLoopback });
      assert.ok(!r.ok, path);
      assert.equal(r.reason, "invalid", `${path}: ${r.detail}`);
    }
  } finally {
    await server.close();
  }
});

test("timeouts: no response, stalled body and an overall deadline", async () => {
  const server = await startServer((req, res) => {
    if (req.url === "/silent") return; // never answers
    if (req.url === "/stall") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("start");
      return;
    }
    if (req.url === "/drip") {
      res.writeHead(200, { "content-type": "text/plain" });
      const timer = setInterval(() => res.write("."), 40);
      res.on("close", () => clearInterval(timer));
    }
  });
  try {
    const silent = await safeFetch(`${server.url}/silent`, { testAllowAddress: allowLoopback, phaseTimeoutsMs: { firstByteMs: 150 } });
    assert.ok(!silent.ok);
    assert.equal(silent.reason, "timeout");
    const stall = await safeFetch(`${server.url}/stall`, { testAllowAddress: allowLoopback, phaseTimeoutsMs: { idleMs: 150 } });
    assert.ok(!stall.ok);
    assert.equal(stall.reason, "timeout");
    const drip = await safeFetch(`${server.url}/drip`, { testAllowAddress: allowLoopback, timeoutMs: 400, phaseTimeoutsMs: { idleMs: 5000 } });
    assert.ok(!drip.ok);
    assert.equal(drip.reason, "timeout");
  } finally {
    await server.close();
  }
});

test("an AbortSignal cancels before and during a request", async () => {
  const server = await startServer(() => {});
  try {
    const already = AbortSignal.abort();
    const a = await safeFetch(server.url, { testAllowAddress: allowLoopback, signal: already });
    assert.ok(!a.ok);
    assert.equal(a.reason, "aborted");
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const b = await safeFetch(server.url, { testAllowAddress: allowLoopback, signal: controller.signal, timeoutMs: 5000 });
    assert.ok(!b.ok);
    assert.equal(b.reason, "aborted", "the caller's abort ended it, not the five seconds");
  } finally {
    await server.close();
  }
});

test("refused connections are 'unreachable'", async () => {
  const server = await startServer(() => {});
  const url = server.url;
  await server.close();
  const result = await safeFetch(url, { testAllowAddress: allowLoopback });
  assert.ok(!result.ok);
  assert.equal(result.reason, "unreachable");
});

test("failure details never include the query string or credentials of the URL", async () => {
  const result = await safeFetch("http://10.0.0.1/feed/aaaabbbbccccddddeeeeffff1111?token=SECRETVALUE123");
  assert.ok(!result.ok);
  assert.doesNotMatch(result.detail + result.message, /SECRETVALUE123|aaaabbbbcccc/);
});

test("IPv6 literal hosts work when allowed for tests (brackets are handled)", async (t) => {
  const net = await import("node:net");
  const http = await import("node:http");
  const server = http.createServer((_req, res) => send(res, 200, "text/plain", "v6 ok"));
  const listening = await new Promise<boolean>((resolve) => {
    server.once("error", () => resolve(false));
    server.listen(0, "::1", () => resolve(true));
  });
  if (!listening) {
    t.skip("IPv6 loopback is not available on this host");
    return;
  }
  const port = (server.address() as import("node:net").AddressInfo).port;
  try {
    const refused = await safeFetch(`http://[::1]:${port}/`);
    assert.ok(!refused.ok && refused.reason === "blocked");
    const allowed = await safeFetch(`http://[::1]:${port}/`, { testAllowAddress: (ip) => ip === "::1" });
    assert.ok(allowed.ok, JSON.stringify(allowed));
    assert.equal(allowed.response.body.toString(), "v6 ok");
    assert.equal(net.isIP(allowed.response.remoteAddress ?? ""), 6);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test("resolveDestination returns only validated addresses for names and literals", async () => {
  const good = await resolveDestination("feeds.example", { resolver: async () => ["93.184.216.34", "2606:2800:220:1::1"] });
  assert.ok(good.ok);
  assert.equal(good.addresses.length, 2);
  const literal = await resolveDestination("[2606:4700:4700::1111]");
  assert.ok(literal.ok);
  const bad = await resolveDestination("feeds.example", { resolver: async () => ["93.184.216.34", "192.168.0.9"] });
  assert.ok(!bad.ok);
  assert.equal(bad.reason, "blocked");
});

test("HTTPS certificates are verified; a trusted local CA works for tests only through the in-process option", async (t) => {
  let openssl = true;
  const dir = mkdtempSync(join(tmpdir(), "purss-tls-"));
  try {
    try {
      execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"), "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:tls.example,IP:127.0.0.1"], { stdio: "ignore" });
    } catch {
      openssl = false;
    }
    if (!openssl) {
      t.skip("openssl is not available on this host");
      return;
    }
    const key = readFileSync(join(dir, "k.pem"));
    const cert = readFileSync(join(dir, "c.pem"));
    const server = https.createServer({ key, cert }, (_req, res) => send(res, 200, "text/plain", "secure"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as import("node:net").AddressInfo).port;
    try {
      const untrusted = await safeFetch(`https://tls.example:${port}/`, { resolver: async () => ["127.0.0.1"], testAllowAddress: allowLoopback });
      assert.ok(!untrusted.ok);
      assert.equal(untrusted.reason, "unreachable");
      assert.equal(untrusted.message, copy.fetch.badCertificate);
      const trusted = await safeFetch(`https://tls.example:${port}/`, { resolver: async () => ["127.0.0.1"], testAllowAddress: allowLoopback, testTlsCa: cert });
      assert.ok(trusted.ok, JSON.stringify(trusted));
      assert.equal(trusted.response.body.toString(), "secure");
      const wrongName = await safeFetch(`https://other.example:${port}/`, { resolver: async () => ["127.0.0.1"], testAllowAddress: allowLoopback, testTlsCa: cert });
      assert.ok(!wrongName.ok, "a certificate for another name must be rejected");
    } finally {
      server.close();
      server.closeAllConnections();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the address checks never consult the environment, so nothing set there can switch them off", async () => {
  const reads: string[] = [];
  const original = process.env;
  process.env = new Proxy(original, {
    get: (target, key, receiver) => (reads.push(String(key)), Reflect.get(target, key, receiver)),
    has: (target, key) => (reads.push(String(key)), Reflect.has(target, key)),
    ownKeys: (target) => (reads.push("(all names)"), Reflect.ownKeys(target)),
  });
  const refused = [];
  try {
    refused.push(await safeFetch("http://127.0.0.1/"));
    refused.push(await safeFetch("http://10.0.0.5/feed"));
    refused.push(await safeFetch("http://rebinds.example/", { resolver: async () => ["10.0.0.1"] }));
  } finally {
    process.env = original;
  }
  for (const r of refused) assert.ok(!r.ok && r.reason === "blocked", JSON.stringify(r));
  assert.deepEqual(reads, []);
});

test("a name that was not answered in time is asked once more, and the second answer is validated like any other", async () => {
  const server = await startServer((_req, res) => send(res, 200, "text/plain", "ok"));
  try {
    let calls = 0;
    const late: Resolver = (_host, signal) => {
      calls++;
      return calls === 1 ? new Promise<string[]>((_resolve, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted")))) : Promise.resolve(["127.0.0.1"]);
    };
    const ok = await safeFetch(`http://slow.example:${server.port}/`, { resolver: late, testAllowAddress: allowLoopback, phaseTimeoutsMs: { resolveMs: 80 } });
    assert.ok(ok.ok, JSON.stringify(ok));
    assert.equal(calls, 2);
    // Two silences in a row are still a timeout, and a private answer on the second try is still refused.
    let twice = 0;
    const never: Resolver = () => { twice++; return new Promise(() => {}); };
    const gone = await safeFetch("http://slow.example/", { resolver: never, phaseTimeoutsMs: { resolveMs: 50 } });
    assert.ok(!gone.ok && gone.reason === "timeout");
    assert.equal(twice, 2, "asked twice, not more");
    let n = 0;
    const rebinding: Resolver = () => { n++; return n === 1 ? new Promise(() => {}) : Promise.resolve(["10.0.0.9"]); };
    const blocked = await safeFetch("http://slow.example/", { resolver: rebinding, phaseTimeoutsMs: { resolveMs: 50 } });
    assert.ok(!blocked.ok && blocked.reason === "blocked");
  } finally {
    await server.close();
  }
});

test("the address a socket really connected to is judged again: a connection that lands on a forbidden address is refused", async () => {
  const server = await startServer((_req, res) => send(res, 200, "text/plain", "secret"));
  try {
    // The name is validated as an allowed address, and the socket then lands on one that is not allowed any more.
    let judged = 0;
    const allowedOnce = (ip: string) => ip === "127.0.0.1" && judged++ === 0;
    const result = await safeFetch(`http://lands.example:${server.port}/`, { resolver: async () => ["127.0.0.1"], testAllowAddress: allowedOnce });
    assert.ok(!result.ok, "the answer of a forbidden address is never handed on");
    assert.equal(result.reason, "blocked");
    assert.equal(result.message, copy.address.private);
    // The same name, still allowed when the socket has connected, is fetched.
    const fine = await safeFetch(`http://lands.example:${server.port}/`, { resolver: async () => ["127.0.0.1"], testAllowAddress: allowLoopback });
    assert.ok(fine.ok);
    assert.equal(fine.response.remoteAddress, "127.0.0.1");
  } finally {
    await server.close();
  }
});

test("at most three layers of content-encoding are undone: three are read, four are refused", async () => {
  const text = "<rss>".padEnd(5000, "x");
  const layers = (n: number) => Array.from({ length: n }).reduce<Buffer>((body) => gzipSync(body), Buffer.from(text));
  const server = await startServer((req, res) => {
    const n = Number(req.url!.slice(1));
    send(res, 200, "application/xml", layers(n), { "content-encoding": Array(n).fill("gzip").join(", ") });
  });
  try {
    const three = await safeFetch(`${server.url}/3`, { testAllowAddress: allowLoopback });
    assert.ok(three.ok);
    assert.equal(three.response.body.toString(), text);
    const four = await safeFetch(`${server.url}/4`, { testAllowAddress: allowLoopback });
    assert.ok(!four.ok);
    assert.equal(four.reason, "invalid");
    assert.equal(four.message, copy.fetch.unreadableResponse);
  } finally {
    await server.close();
  }
});

test("an address longer than the cap is refused before anything is resolved, and one at the cap is not", async () => {
  const pad = (length: number) => `http://long.example/${"a".repeat(length - "http://long.example/".length)}`;
  const resolved: string[] = [];
  const resolver: Resolver = async (host) => (resolved.push(host), ["10.0.0.1"]);
  const over = await safeFetch(pad(MAX_URL_LENGTH + 1), { resolver });
  assert.ok(!over.ok);
  assert.equal(over.reason, "invalid");
  assert.equal(over.message, copy.address.tooLong);
  assert.deepEqual(resolved, [], "nothing was resolved for it");
  const exact = await safeFetch(pad(MAX_URL_LENGTH), { resolver });
  assert.ok(!exact.ok);
  assert.equal(exact.reason, "blocked", "the address at the cap was read as an address, and its name refused for what it resolves to");
  assert.deepEqual(resolved, ["long.example"]);
});

test("every redirect hop is judged like a pasted address: its length, its port and its scheme", async () => {
  const hostile = [
    `http://far.example/${"a".repeat(MAX_URL_LENGTH)}`,
    "http://far.example:25/feed",
    "https://far.example:6379/",
    "ftp://far.example/feed",
  ];
  for (const location of hostile) {
    const server = await startServer((_req, res) => send(res, 302, "text/plain", "", { location }));
    try {
      const asked: string[] = [];
      const resolver: Resolver = async (host) => (asked.push(host), ["10.0.0.1"]);
      const result = await safeFetch(server.url, { testAllowAddress: allowLoopback, resolver });
      assert.ok(!result.ok, location.slice(0, 40));
      assert.ok(result.reason === "invalid" || result.reason === "blocked", `${location.slice(0, 40)}: ${result.reason}`);
      assert.deepEqual(asked, [], `${location.slice(0, 40)}: the hop's name was never resolved`);
    } finally {
      await server.close();
    }
  }
});
