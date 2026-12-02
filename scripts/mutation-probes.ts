#!/usr/bin/env node
/**
 * Do the tests still catch the faults they were written for? Each probe in mutation-probes.json breaks one
 * guard in the product's code (an account filter dropped, an address check skipped, a limit moved by one),
 * runs the test file that must notice, and puts the code back. A probe whose test still passes is a test that
 * no longer guards anything; a probe whose text is no longer in its file is out of date and needs rewriting
 * along with the code. Exit 0: every probe was caught; 1: a probe survived or is out of date.
 *
 *   node scripts/mutation-probes.ts [--only <text in the source or test path>]
 *
 * It edits the source files in this checkout one at a time and restores each from memory, also when
 * interrupted. It refuses to touch a file with uncommitted changes. Run it under the host's work lock.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

type Probe = { source: string; find: string; replace: string; test: string };

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const probes = JSON.parse(readFileSync(path.join(repo, "scripts/mutation-probes.json"), "utf8")) as Probe[];
const onlyAt = process.argv.indexOf("--only");
const only = onlyAt > 0 ? process.argv[onlyAt + 1] : undefined;
const chosen = only ? probes.filter((p) => p.source.includes(only) || p.test.includes(only)) : probes;
const TEST_TIMEOUT_MS = 300_000;

let restore: (() => void) | null = null;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => { restore?.(); process.exit(130); });
}

function dirty(file: string): boolean {
  const status = spawnSync("git", ["status", "--porcelain", "--", file], { cwd: repo, encoding: "utf8" });
  return status.status !== 0 || status.stdout.trim() !== "";
}

const survived: Probe[] = [];
const stale: Probe[] = [];
for (const [index, probe] of chosen.entries()) {
  const file = path.join(repo, probe.source);
  const label = `${index + 1}/${chosen.length} ${probe.source} → ${probe.test}`;
  if (dirty(probe.source)) {
    console.error(`${label}: the file has uncommitted changes; commit or stash them first.`);
    process.exit(1);
  }
  const original = readFileSync(file, "utf8");
  if (original.split(probe.find).length !== 2) {
    stale.push(probe);
    console.log(`${label}: OUT OF DATE (the text to break is not in the file exactly once)`);
    continue;
  }
  restore = () => writeFileSync(file, original);
  try {
    writeFileSync(file, original.replace(probe.find, () => probe.replace));
    const run = spawnSync(process.execPath, ["--test", probe.test], { cwd: repo, encoding: "utf8", timeout: TEST_TIMEOUT_MS });
    if (run.status === 0) {
      survived.push(probe);
      console.log(`${label}: SURVIVED (the test passed with the guard broken)`);
    } else {
      console.log(`${label}: caught${run.error ? " (timed out)" : ""}`);
    }
  } finally {
    restore();
    restore = null;
  }
}

console.log(`\n${chosen.length - survived.length - stale.length} caught, ${survived.length} survived, ${stale.length} out of date.`);
for (const p of [...survived, ...stale]) console.log(`- ${p.source}: ${JSON.stringify(p.find)} → ${p.test}`);
process.exit(survived.length || stale.length ? 1 : 0);
