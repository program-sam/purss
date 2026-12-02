// Fails early, with the reason, when the tests would fail for a reason that is not the code's: the wrong Node, or a node_modules that does
// not match the workspace (a package added or moved since `npm ci`, a link that leads nowhere). Runs in front of `npm test` and `npm run check`.
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

type Manifest = { name?: string; engines?: { node?: string }; dependencies?: Record<string, string>; devDependencies?: Record<string, string> };

function readManifest(directory: string): Manifest | null {
  try {
    return JSON.parse(readFileSync(path.join(directory, 'package.json'), 'utf8')) as Manifest;
  } catch {
    return null;
  }
}

/** The packages under apps/ and packages/ that have a manifest, as directories relative to the root. */
function workspaceDirectories(root: string): string[] {
  const found: string[] = [];
  for (const parent of ['apps', 'packages']) {
    let names: string[] = [];
    try {
      names = readdirSync(path.join(root, parent)).sort();
    } catch {
      continue;
    }
    for (const name of names) if (readManifest(path.join(root, parent, name))) found.push(`${parent}/${name}`);
  }
  return found;
}

/** What is wrong with this machine's setup for the tests, one sentence each; none when it is ready. */
export function checkInstall(root: string, nodeVersion: string): string[] {
  const problems: string[] = [];
  const rootManifest = readManifest(root);
  const wanted = Number(/(\d+)/.exec(rootManifest?.engines?.node ?? '')?.[1]);
  if (!wanted) problems.push('package.json does not say which Node it needs (engines.node).');
  else if (Number(nodeVersion.split('.')[0]) < wanted) problems.push(`Node ${wanted} or newer is needed and this is Node ${nodeVersion}: put Node ${wanted} first on PATH.`);

  const modules = path.join(root, 'node_modules');
  if (!existsSync(modules)) return [...problems, 'node_modules is missing: run `npm ci`.'];

  const directories = workspaceDirectories(root);
  for (const directory of directories) {
    const name = readManifest(path.join(root, directory))?.name;
    if (!name) continue;
    const link = path.join(modules, name);
    let linked = false;
    try {
      linked = lstatSync(link).isSymbolicLink();
    } catch { /* no entry at all */ }
    if (!linked) problems.push(`node_modules has no link for ${name} (${directory}).`);
    else if (!existsSync(link)) problems.push(`node_modules/${name} is a link to a directory that is gone.`);
    else if (realpathSync(link) !== realpathSync(path.join(root, directory))) problems.push(`node_modules/${name} leads somewhere other than ${directory}.`);
  }

  const missing = new Map<string, string[]>();
  for (const directory of ['', ...directories]) {
    const manifest = readManifest(path.join(root, directory));
    for (const dependency of Object.keys({ ...manifest?.dependencies, ...manifest?.devDependencies })) {
      if (existsSync(path.join(root, directory, 'node_modules', dependency)) || existsSync(path.join(modules, dependency))) continue;
      missing.set(dependency, [...(missing.get(dependency) ?? []), directory || 'the root']);
    }
  }
  if (missing.size > 0) {
    const shown = [...missing].slice(0, 8).map(([dependency, needers]) => `${dependency} (${needers.join(', ')})`);
    problems.push(`node_modules lacks ${missing.size} declared package${missing.size === 1 ? '' : 's'}: ${shown.join('; ')}${missing.size > shown.length ? '; ...' : ''}.`);
  }
  return problems;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const problems = checkInstall(fileURLToPath(new URL('../', import.meta.url)), process.versions.node);
  if (problems.length > 0) {
    console.error(`The tests cannot run here:\n${problems.map((problem) => `  - ${problem}`).join('\n')}\nCI runs Node 26 after \`npm ci\`; do the same here.`);
    process.exitCode = 1;
  }
}
