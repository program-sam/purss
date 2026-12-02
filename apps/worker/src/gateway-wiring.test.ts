import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { parseFeed } from "@purss/connectors";
import { loadConfig } from "../../egress/src/config.ts";
import { startEgress } from "../../egress/src/server.ts";
import { allowLoopback, startUpstream, viaProxy } from "../../egress/src/testing.ts";
import { loadWorkerConfig } from "./config.ts";
import { trimmedEngineUrl } from "./secrets.ts";

/*
 * The worker and egress each carry their own idea of where the feed gateway is (the worker's address for it, egress's alias and port),
 * and the two share a key file in the data directory. Both come from a fresh installation's defaults here, in one process.
 */

const RSS = `<?xml version="1.0"?><rss version="2.0"><channel><title>Big Show</title><link>https://show.example/</link><description>d</description>
<item><title>Episode 2</title><guid>ep-2</guid><pubDate>Tue, 02 Jun 2026 00:00:00 GMT</pubDate></item>
<item><title>Episode 1</title><guid>ep-1</guid><pubDate>Mon, 01 Jun 2026 00:00:00 GMT</pubDate></item></channel></rss>`;

test("the gateway address the worker gives the engine for a big feed reaches the gateway through the proxy, with the defaults of an installation", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "purss-gateway-wiring-"));
  const upstream = await startUpstream((_req, res) => {
    res.writeHead(200, { "content-type": "application/rss+xml" });
    res.end(RSS);
  });
  let stop = async () => {};
  try {
    mkdirSync(path.join(dir, "secrets"));
    writeFileSync(path.join(dir, "secrets", "service-token"), "t".repeat(48));
    writeFileSync(path.join(dir, "secrets", "feed-trim-key"), "k".repeat(48));
    const worker = loadWorkerConfig({ PURSS_DATA_DIR: dir });
    const config = loadConfig({ PURSS_DATA_DIR: dir, EGRESS_PROXY_PORT: "0", EGRESS_CONTROL_PORT: "0" }, "/");
    // Egress lists the gateway under its own name and port; those stay as they are. Only the listener takes a free port here, and the name is pointed at it.
    const [alias] = config.internalDestinations;
    config.gateway.port = 0;
    const egress = await startEgress(config, { testAllowAddress: allowLoopback, resolver: async () => ["127.0.0.1"] });
    stop = egress.stop;
    alias!.connectPort = egress.ports.gateway;

    const engineUrl = trimmedEngineUrl(worker.secretsDir, `http://feeds.test:${upstream.port}/feed.xml`, worker.gatewayEngineUrl);
    assert.ok(engineUrl, "the worker has a key, so it has an address for the engine");
    const answer = await viaProxy(egress.ports.proxy, engineUrl);
    assert.equal(answer.status, 200, answer.body.toString());
    assert.deepEqual(parseFeed(answer.body.toString(), "application/rss+xml", { maxItems: 100 }).items.map((i) => i.title), ["Episode 2", "Episode 1"]);
    assert.deepEqual(upstream.requests.map((r) => r.url), ["/feed.xml"], "the gateway fetched the feed itself");
  } finally {
    await stop();
    await upstream.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
