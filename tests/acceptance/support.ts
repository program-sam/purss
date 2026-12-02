// What the browser journeys share: the repository root, free ports, a throwaway directory, the API as a child process,
// condition waits, signing in on the sign-in page, and the screenshot kept when a journey fails.
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type AddressInfo, type Server } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";
import { app as copy } from "@purss/translations/app";
import { TEST_PASSWORD } from "../../apps/api/src/testing.ts";

export const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

export const step = (s: string): void => console.log(`✓ ${s}`);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** Catalogue text as a regular expression source. */
export const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Catalogue text as a regular expression source; a run of spaces matches any whitespace, as the page shows it. */
export const esc = (text: string): string => escapeRe(text).replace(/\s+/g, "\\s+");

/** Ports nothing is listening on now (other worktrees run their journeys in parallel); chosen together, so none repeats. */
export async function freePorts(count: number): Promise<number[]> {
  const servers = await Promise.all(Array.from({ length: count }, () => new Promise<Server>((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => resolve(server));
  })));
  const ports = servers.map((server) => (server.address() as AddressInfo).port);
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  return ports;
}

/** A throwaway directory for one journey, removed with `rmSync(work, { recursive: true, force: true })`. */
export function workDir(name: string): string {
  return mkdtempSync(path.join(os.tmpdir(), `purss-${name}-`));
}

/** The built web app: where it was built, or a copy of it in `copyInto` for a journey that serves its own folder. */
export function webDist(copyInto?: string): string {
  const built = path.join(repo, "apps/web/dist");
  if (!existsSync(path.join(built, "index.html"))) throw new Error("Build the web app first: npm run build");
  if (!copyInto) return built;
  const copied = path.join(copyInto, "dist");
  cpSync(built, copied, { recursive: true });
  return copied;
}

export type Installation = {
  port: number;
  /** `http://<host>:<port>`, which is also what the API takes as its public address. */
  origin: string;
  dataDir: string;
  /** What the API process is started with; the journey's own variables go over it. */
  env: NodeJS.ProcessEnv;
};

/** An API of its own on free ports, with a throwaway data directory under `work` and the built web app. */
export async function installation(work: string, options: { host?: string; copyWeb?: boolean; env?: NodeJS.ProcessEnv } = {}): Promise<Installation> {
  const [port, internalPort] = (await freePorts(2)) as [number, number];
  const origin = `http://${options.host ?? "localhost"}:${port}`;
  const dataDir = path.join(work, "data");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PURSS_DATA_DIR: dataDir,
    PURSS_PORT: String(port),
    PURSS_INTERNAL_PORT: String(internalPort),
    PURSS_PUBLIC_ORIGIN: origin,
    PURSS_WEB_DIST: webDist(options.copyWeb ? work : undefined),
    PURSS_DISK_RESERVE_BYTES: "0",
    ...options.env,
  };
  return { port, origin, dataDir, env };
}

/** The API as a child process, started from the repository the way a deployment starts it. */
export class Api {
  #child: ChildProcess | null = null;
  #stopping = false;
  #log = "";

  get log(): string {
    return this.#log;
  }

  start(env: NodeJS.ProcessEnv): void {
    const child = spawn(process.execPath, ["apps/api/src/main.ts"], { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
    this.#child = child;
    this.#stopping = false;
    this.#log = "";
    child.stdout.on("data", (d) => { this.#log += d; });
    child.stderr.on("data", (d) => { this.#log += d; });
    child.on("exit", (code) => { if (code && !this.#stopping) console.error(`[api] exited ${code}\n${this.#log.slice(-2000)}`); });
  }

  async stop(): Promise<void> {
    const child = this.#child;
    this.#stopping = true;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
  }

  /** Waits until the API answers. */
  async ready(origin: string, ms = 30_000): Promise<void> {
    await waitFor("the API", async () => (await fetch(`${origin}/api/session`)).ok, ms);
  }

  /** Stops the API and starts it again with `env`, to see what a restart or a different setting does. */
  async restart(origin: string, env: NodeJS.ProcessEnv): Promise<void> {
    await this.stop();
    this.start(env);
    await this.ready(origin);
  }
}

/** Polls `until` (an error counts as "not yet") and throws once `ms` have passed. */
export async function waitFor(what: string, until: () => Promise<boolean> | boolean, ms = 10_000, everyMs = 200): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    if (await Promise.resolve(until()).catch(() => false)) return;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await sleep(everyMs);
  }
}

/** Signs in on the sign-in page with the shared test password, leaves the first-visit question for later, and waits for Home. */
export async function signIn(page: Page, origin: string, email: string, options: { shared?: boolean } = {}): Promise<void> {
  await page.goto(`${origin}/app/`);
  await page.waitForURL(/\/signin/);
  await page.getByRole("textbox", { name: copy.words.emailAddress }).fill(email);
  await page.getByLabel(copy.words.password, { exact: true }).fill(TEST_PASSWORD);
  if (options.shared) await page.getByRole("checkbox", { name: new RegExp(esc(copy.words.thisIsASharedComputer)) }).check();
  await page.getByRole("button", { name: copy.words.signIn, exact: true }).click();
  // The question is drawn in the same pass as the page behind it, so whichever shows first says whether it is there.
  const firstVisit = page.getByRole("dialog", { name: copy.dialogs.firstVisitQuestion.title });
  const notNow = firstVisit.getByRole("button", { name: copy.words.notNow, exact: true });
  const home = page.getByRole("heading", { name: copy.words.home });
  await notNow.or(home).first().waitFor();
  if (await notNow.isVisible()) {
    await notNow.click();
    await firstVisit.waitFor({ state: "hidden" });
  }
  await home.waitFor();
}

/**
 * Where a failing journey leaves its screenshot: `PURSS_FAILURE_DIR` when set (the workflow uploads it), else the system's
 * temporary directory. Never inside a journey's own data directory, which is removed at the end.
 */
export async function failureShot(page: Page | null | undefined, name: string): Promise<void> {
  if (!page) return;
  const dir = process.env.PURSS_FAILURE_DIR ?? os.tmpdir();
  mkdirSync(dir, { recursive: true });
  const shot = path.join(dir, `purss-${name}-failure.png`);
  await page.screenshot({ path: shot, fullPage: true }).then(() => console.error(`Screenshot: ${shot}`), () => undefined);
}

/** Runs a journey and says how it ended; the exit code is non-zero when it failed. `cleanup` always runs. */
export async function journey(title: string, run: () => Promise<void>, cleanup: () => Promise<void> | void): Promise<void> {
  try {
    await run();
    console.log(`\n${title} passed.`);
  } catch (err) {
    console.error(`\n${title} FAILED:`, err instanceof Error ? err.stack ?? err.message : err);
    process.exitCode = 1;
  } finally {
    await cleanup();
  }
}

/** Removes a journey's throwaway directory. */
export function removeWork(work: string): void {
  rmSync(work, { recursive: true, force: true });
}
