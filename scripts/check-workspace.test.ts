import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { checkWorkspace, docFiles, workspacePaths } from './check-workspace.ts';

async function fixture(context: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'purss-scaffold-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  for (const [index, directory] of ['', ...workspacePaths].entries()) {
    const target = path.join(root, directory);
    await mkdir(target, { recursive: true });
    await writeFile(path.join(target, 'package.json'), JSON.stringify({
      name: `fixture-${index}`,
      private: true,
      ...(directory ? {} : { workspaces: ['apps/*', 'packages/*'] }),
    }));
  }
  const documents = [
    'README.md', 'AGENTS.md', 'infra/README.md', 'tests/acceptance/README.md',
    ...workspacePaths.map((directory) => `${directory}/README.md`),
    ...docFiles.map((filename) => `docs/${filename}`),
  ];
  for (const document of documents) {
    await mkdir(path.dirname(path.join(root, document)), { recursive: true });
    await writeFile(path.join(root, document), '# Fixture\n');
  }
  return root;
}

test('rejects duplicate package names and non-private packages', async (context) => {
  const root = await fixture(context);
  await writeFile(path.join(root, 'apps/web/package.json'), JSON.stringify({ name: 'fixture-0' }));
  const result = await checkWorkspace(root);
  assert.ok(result.errors.some((error) => error.includes('duplicate package name')));
  assert.ok(result.errors.some((error) => error.includes('must remain private')));
});

test('rejects local link destinations outside the repository', async (context) => {
  const root = await fixture(context);
  await writeFile(path.join(root, 'README.md'), '[outside](../outside.md)');
  const result = await checkWorkspace(root);
  assert.ok(result.errors.some((error) => error.includes('link escapes repository')));
});
