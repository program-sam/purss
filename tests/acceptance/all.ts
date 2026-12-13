// Runs the browser journeys one after the other, each in a process of its own, goes on after one fails, says which did, and exits non-zero if any
// failed. `--hermetic` leaves out the core journey (run.ts), which needs podman and the network; `--only offline,home` runs just those.
// Run: node tests/acceptance/all.ts [--hermetic] [--only a,b] (after npm run build and npm run build:extension)
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** In the order they run. The core journey runs against the real stack and comes first; a journey that hangs is stopped after `minutes`. */
const JOURNEYS = [
  { name: "run", realStack: true, minutes: 30 },
  { name: "offline", realStack: false, minutes: 15 },
  { name: "home", realStack: false, minutes: 20 },
  { name: "rtl", realStack: false, minutes: 15 },
  { name: "connect", realStack: false, minutes: 15 },
  { name: "oauth", realStack: false, minutes: 15 },
  { name: "media", realStack: false, minutes: 15 },
  { name: "eink", realStack: false, minutes: 15 },
  { name: "email", realStack: false, minutes: 15 },
  { name: "send", realStack: false, minutes: 20 },
  { name: "google", realStack: false, minutes: 15 },
  { name: "extension", realStack: false, minutes: 15 },
  { name: "published", realStack: false, minutes: 5 },
];

/** Which journeys the arguments ask for; says what is wrong with them when nothing can run. */
export function choose(args: readonly string[]): { names: string[] } | { error: string } {
  let hermetic = false;
  let only: string[] | null = null;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--hermetic") hermetic = true;
    else if (arg === "--only") only = (args[++i] ?? "").split(",").filter(Boolean);
    else return { error: `Unknown argument ${arg}. Use --hermetic and --only a,b.` };
  }
  const known = JOURNEYS.map((journey) => journey.name);
  const unknown = (only ?? []).filter((name) => !known.includes(name));
  if (unknown.length > 0) return { error: `No journey named ${unknown.join(", ")}. They are: ${known.join(", ")}.` };
  const names = JOURNEYS.filter((journey) => (!only || only.includes(journey.name)) && !(hermetic && journey.realStack)).map((journey) => journey.name);
  return names.length > 0 ? { names } : { error: "Nothing to run: --hermetic leaves out the only journey asked for." };
}

type Outcome = { name: string; result: "passed" | "FAILED" | "TIMED OUT"; seconds: number };

function run(name: string, minutes: number): Promise<Outcome> {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), `${name}.ts`)], { stdio: "inherit" });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGTERM"); }, minutes * 60_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ name, result: timedOut ? "TIMED OUT" : code === 0 ? "passed" : "FAILED", seconds: Math.round((Date.now() - started) / 1000) });
    });
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const chosen = choose(process.argv.slice(2));
  if ("error" in chosen) {
    console.error(chosen.error);
    process.exit(2);
  }
  const outcomes: Outcome[] = [];
  for (const name of chosen.names) {
    console.log(`\n==== ${name} ====`);
    outcomes.push(await run(name, JOURNEYS.find((journey) => journey.name === name)!.minutes));
  }
  console.log("\n==== journeys ====");
  for (const o of outcomes) console.log(`${o.result.padEnd(9)} ${o.name.padEnd(10)} ${o.seconds}s`);
  if (outcomes.some((o) => o.result !== "passed")) process.exitCode = 1;
}
