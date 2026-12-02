#!/usr/bin/env node
/**
 * Do the tests still catch the faults they were written for? Each probe in mutation-probes.json breaks one
 * guard in the product's code (an account filter dropped, an address check skipped, a limit moved by one),
 * runs the test file that must notice, and puts the code back. A probe whose test still passes is a test that
 * no longer guards anything; a probe whose text is no longer in its file is out of date and needs rewriting
 * along with the code. Each test file is first run on the unbroken code and must pass there, so a test that fails anyway
 * (a broken checkout, a missing browser) is reported as such and never counts as a catch; so is a mutation that stops the test file
 * from loading, hangs it, or ends it by a signal. Exit 0: every probe was caught;
 * 1: a probe survived, is out of date, or could not be judged.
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
const TEST_TIMEOUT_MS = 600_000;
const PER_TEST_TIMEOUT_MS = 60_000;

let restore: (() => void) | null = null;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => { restore?.(); process.exit(130); });
}

function dirty(file: string): boolean {
  const status = spawnSync("git", ["status", "--porcelain", "--", file], { cwd: repo, encoding: "utf8" });
  return status.status !== 0 || status.stdout.trim() !== "";
}

// Each test has a time limit of its own, so a mutation that leaves a caller waiting for ever fails that test instead of hanging the file.
const runTest = (test: string) => spawnSync(process.execPath, ["--test", `--test-timeout=${PER_TEST_TIMEOUT_MS}`, test], { cwd: repo, encoding: "utf8", timeout: TEST_TIMEOUT_MS });

const unjudged: Probe[] = [];
const baselineFailed = new Set<string>();
for (const test of new Set(chosen.map((p) => p.test))) {
  const run = runTest(test);
  if (run.status !== 0) {
    baselineFailed.add(test);
    console.log(`${test}: FAILS ON THE UNBROKEN CODE${run.error ? ` (${run.error.message})` : ""}; its probes are not judged`);
  }
}

const survived: Probe[] = [];
const stale: Probe[] = [];
for (const [index, probe] of chosen.entries()) {
  const file = path.join(repo, probe.source);
  const label = `${index + 1}/${chosen.length} ${probe.source} → ${probe.test}`;
  if (baselineFailed.has(probe.test)) { unjudged.push(probe); continue; }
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
    const run = runTest(probe.test);
    const output = `${run.stdout}\n${run.stderr}`;
    // A mutation that stops the test file from loading at all (a syntax or import error), a hang or a signal says nothing about the
    // test's assertions, so it is not counted as a catch.
    const unloadable = /SyntaxError|ERR_MODULE_NOT_FOUND|ERR_PACKAGE_PATH_NOT_EXPORTED|Cannot find module/.test(output);
    if (run.status === 0) {
      survived.push(probe);
      console.log(`${label}: SURVIVED (the test passed with the guard broken)`);
    } else if (run.error || run.signal || unloadable) {
      unjudged.push(probe);
      console.log(`${label}: NOT JUDGED (${run.error ? run.error.message : run.signal ? `ended by ${run.signal}` : "the test file did not load"})`);
    } else {
      console.log(`${label}: caught`);
    }
  } finally {
    restore();
    restore = null;
  }
}

console.log(`\n${chosen.length - survived.length - stale.length - unjudged.length} caught, ${survived.length} survived, ${stale.length} out of date, ${unjudged.length} not judged.`);
for (const p of [...survived, ...stale, ...unjudged]) console.log(`- ${p.source}: ${JSON.stringify(p.find)} → ${p.test}`);
process.exit(survived.length || stale.length || unjudged.length ? 1 : 0);
