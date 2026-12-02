import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { checkInstall } from './test-preflight.ts';

/** A root with two workspace packages, each linked in node_modules, one third-party package installed and needed by the root. */
async function fixture(context: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'purss-preflight-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'root', engines: { node: '>=26' }, devDependencies: { typescript: '^7' } }));
  for (const [directory, name] of [['apps/web', '@purss/web'], ['packages/domain', '@purss/domain']] as const) {
    await mkdir(path.join(root, directory), { recursive: true });
    await writeFile(path.join(root, directory, 'package.json'), JSON.stringify({ name, dependencies: { '@purss/domain': '*' } }));
  }
  await mkdir(path.join(root, 'node_modules/@purss'), { recursive: true });
  await mkdir(path.join(root, 'node_modules/typescript'), { recursive: true });
  await symlink(path.join(root, 'apps/web'), path.join(root, 'node_modules/@purss/web'));
  await symlink(path.join(root, 'packages/domain'), path.join(root, 'node_modules/@purss/domain'));
  return root;
}

test('a matching install on the needed Node has nothing to report', async (context) => {
  assert.deepEqual(checkInstall(await fixture(context), '26.1.0'), []);
});

test('an older Node is named with the version it needs', async (context) => {
  const problems = checkInstall(await fixture(context), '24.11.1');
  assert.equal(problems.length, 1);
  assert.match(problems[0]!, /Node 26 or newer is needed and this is Node 24\.11\.1/);
});

test('a workspace package with no link, a link to nowhere and a link to another package are each reported', async (context) => {
  const root = await fixture(context);
  await rm(path.join(root, 'node_modules/@purss/web'));
  assert.deepEqual(checkInstall(root, '26.0.0'), ['node_modules has no link for @purss/web (apps/web).']);

  await symlink(path.join(root, 'apps/gone'), path.join(root, 'node_modules/@purss/web'));
  assert.deepEqual(checkInstall(root, '26.0.0'), ['node_modules/@purss/web is a link to a directory that is gone.']);

  await rm(path.join(root, 'node_modules/@purss/web'));
  await symlink(path.join(root, 'packages/domain'), path.join(root, 'node_modules/@purss/web'));
  assert.deepEqual(checkInstall(root, '26.0.0'), ['node_modules/@purss/web leads somewhere other than apps/web.']);
});

test('a package that a manifest declares and node_modules lacks is reported with who needs it, whether it is installed at the root or beside the workspace', async (context) => {
  const root = await fixture(context);
  await rm(path.join(root, 'node_modules/typescript'), { recursive: true });
  assert.deepEqual(checkInstall(root, '26.0.0'), ['node_modules lacks 1 declared package: typescript (the root).']);
  await mkdir(path.join(root, 'node_modules/typescript'), { recursive: true });

  await writeFile(path.join(root, 'apps/web/package.json'), JSON.stringify({ name: '@purss/web', dependencies: { react: '*' } }));
  assert.deepEqual(checkInstall(root, '26.0.0'), ['node_modules lacks 1 declared package: react (apps/web).']);
  await mkdir(path.join(root, 'apps/web/node_modules/react'), { recursive: true });
  assert.deepEqual(checkInstall(root, '26.0.0'), []);
});

test('with no node_modules at all the answer is to install, and a root that names no Node is reported too', async (context) => {
  const root = await fixture(context);
  await rm(path.join(root, 'node_modules'), { recursive: true });
  assert.deepEqual(checkInstall(root, '26.0.0'), ['node_modules is missing: run `npm ci`.']);
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'root' }));
  assert.deepEqual(checkInstall(root, '26.0.0'), ['package.json does not say which Node it needs (engines.node).', 'node_modules is missing: run `npm ci`.']);
});
