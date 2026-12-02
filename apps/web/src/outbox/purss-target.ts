import type { ItemDTO, WorkflowState } from "@purss/domain";
import { call, signIn, startTestServer } from "../../../api/src/features-testing.ts";
import { publicRouter } from "../../../api/src/routes/public.ts";
import { createBasket } from "../../../api/src/services/collections.ts";
import { applySyncBatch } from "../../../api/src/services/sync.ts";
import { batch, entry, makeOwner, makeSource, makeTestApp } from "../../../api/src/testing.ts";
import { setCsrf } from "../api/client.ts";
import { FakePurss } from "./fake-purss.ts";
import { sender as wireSender } from "./instance.ts";
import type { Sender } from "./outbox.ts";

/** The requests a test can make fail. */
export type Kind = "workflow" | "keep" | "clearNew" | "read";

/** What an item is in PURSS, as the tests compare it. */
export type Seen = { workflow: WorkflowState; revision: number; workflowRevision: number; session: string | null; isNew: boolean; baskets: string[] };

/**
 * A PURSS the outbox and the item writer can be run against: the real API (over HTTP, through the web app's own requests) or the fake
 * that stands in for it in the other tests. api-contract.test.ts runs the same scenarios against both.
 */
export type Target = {
  name: string;
  /** Items the test may use, all Undecided and New. */
  items: readonly string[];
  /** Baskets the test may keep items in. */
  baskets: readonly [string, string];
  sender: Sender;
  setDown(down: boolean): void;
  /** The next request of this kind reaches PURSS and is carried out, but its answer never comes back. */
  loseNextAnswer(kind: Kind): void;
  /** The next request of this kind is answered with this server error, and is not carried out. */
  failNext(kind: Kind, status: number): void;
  /** Another device changes the workflow of an item, on the revision PURSS has. */
  elsewhere(id: string, to: WorkflowState): Promise<void>;
  read(id: string): Promise<Seen>;
  close(): Promise<void>;
};

const seen = (it: ItemDTO): Seen => ({ workflow: it.workflow, revision: it.revision, workflowRevision: it.workflowRevision, session: it.playbackWorkflowSessionId, isNew: it.isNew, baskets: [...it.basketIds].sort() });

/** The fake, with the same handles as the real thing. */
export function fakeTarget(count = 3): Target {
  const ids = Array.from({ length: count }, (_, n) => `itm_${n + 1}`);
  const purss = new FakePurss(ids);
  const prefix: Record<Kind, (call: string) => boolean> = {
    workflow: (c) => c.startsWith("workflow "), keep: (c) => c.startsWith("keep ") || c.startsWith("unkeep "), clearNew: (c) => c.startsWith("clearNew "), read: (c) => c.startsWith("get "),
  };
  return {
    name: "the fake",
    items: ids,
    baskets: ["bkt_1", "bkt_2"],
    sender: purss.sender,
    setDown: (down) => { purss.down = down; },
    loseNextAnswer: (kind) => { purss.failures.push({ when: prefix[kind], error: { status: 0, code: "offline", message: "" }, applied: true }); },
    failNext: (kind, status) => { purss.failures.push({ when: prefix[kind], error: { status, code: "unavailable", message: "" } }); },
    elsewhere: async (id, to) => { await purss.sender.workflow(id, to, purss.rows.get(id)!.revision); },
    read: async (id) => seen(purss.dto(id)),
    close: async () => {},
  };
}

const matchers: Record<Kind, (method: string, path: string) => boolean> = {
  workflow: (m, p) => m === "PATCH" && /^\/api\/items\/[^/]+\/state$/.test(p),
  keep: (m, p) => (m === "PUT" || m === "DELETE") && /^\/api\/items\/[^/]+\/baskets\/[^/]+$/.test(p),
  clearNew: (m, p) => m === "POST" && p === "/api/items/bulk",
  read: (m, p) => m === "GET" && /^\/api\/items\/[^/]+$/.test(p),
};

/**
 * The real API on a real database, served over HTTP in this process. The web app's own requests (the outbox's `sender`, through
 * api/client.ts) are pointed at it by answering the page's relative addresses here; connection faults are made in front of it.
 */
export async function realTarget(count = 3): Promise<Target> {
  const { app, cleanup } = makeTestApp();
  const owner = makeOwner(app);
  makeSource(app, owner, "Sediment Letters", "feed/1");
  applySyncBatch(app, owner.engineUserId, batch(Array.from({ length: count }, (_, n) => entry("feed/1", { title: `Post ${n + 1}` }))));
  const ids = app.db.all<{ id: string }>("SELECT id FROM items ORDER BY seq").map((r) => r.id);
  const baskets = ["Reading", "Later"].map((name) => createBasket(app, owner, { name, captureMode: "metadata" }).id) as [string, string];
  const session = signIn(app, owner.accountId);
  const server = await startTestServer(app, [publicRouter()]);
  setCsrf(session.csrf);

  let down = false;
  const lose: Kind[] = [];
  const fail: { kind: Kind; status: number }[] = [];
  const kindOf = (method: string, path: string): Kind | null => (Object.keys(matchers) as Kind[]).find((k) => matchers[k](method, path)) ?? null;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    // The page asks for relative addresses; anything absolute (the tests' own reads) goes straight to the server.
    if (typeof input !== "string" || !input.startsWith("/")) return realFetch(input, init);
    if (down) throw new TypeError("fetch failed");
    const method = init?.method ?? "GET";
    const kind = kindOf(method, input.split("?")[0]!);
    const failing = kind === null ? -1 : fail.findIndex((f) => f.kind === kind);
    if (failing >= 0) {
      const [f] = fail.splice(failing, 1);
      return Response.json({ error: { code: "unavailable", message: "PURSS is busy." } }, { status: f!.status });
    }
    const answered = await realFetch(server.base + input, { ...init, headers: { ...(init?.headers as Record<string, string> | undefined), cookie: session.cookie, origin: app.config.publicOrigin } });
    const losing = kind === null ? -1 : lose.indexOf(kind);
    if (losing >= 0) { lose.splice(losing, 1); await answered.arrayBuffer(); throw new TypeError("fetch failed"); }
    return answered;
  }) as typeof fetch;

  return {
    name: "the real API",
    items: ids,
    baskets,
    sender: wireSender,
    setDown: (value) => { down = value; },
    loseNextAnswer: (kind) => { lose.push(kind); },
    failNext: (kind, status) => { fail.push({ kind, status }); },
    elsewhere: async (id, to) => {
      const now = (await call(app, server.base, "GET", `/api/items/${id}`, session)).json as ItemDTO;
      const done = await call(app, server.base, "PATCH", `/api/items/${id}/state`, session, { workflow: to, expectedRevision: now.revision });
      if (done.status !== 200) throw new Error(`the other device's change was refused: ${done.text}`);
    },
    read: async (id) => seen((await call(app, server.base, "GET", `/api/items/${id}`, session)).json as ItemDTO),
    close: async () => {
      globalThis.fetch = realFetch;
      setCsrf(null);
      await server.close();
      cleanup();
    },
  };
}
