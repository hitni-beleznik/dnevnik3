import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { requestPath, staticFile } from '../deploy/static.mjs';

test('static paths accept ordinary assets and reject ambiguous path segments', () => {
  assert.equal(requestPath('/_next/static/font.woff2?v=1'), '/_next/static/font.woff2');
  assert.equal(requestPath('/%69ndex.html'), '/index.html');
  for (const path of ['//asset.txt', '/.//etc/passwd', '/%2e//etc/passwd', '/././/etc/passwd',
    '/section/../asset.txt', '/%2e/asset.txt', '/%2e%2e/asset.txt',
    '/folder%2fasset.txt', '/folder%5casset.txt', '/%ZZ']) assert.equal(requestPath(path), null);
});

test('static resolution confines real files, including symbolic links, to the export directory', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'razrednik-static-'));
  t.after(() => rm(temp, { recursive:true, force:true }));
  const root = join(await realpath(temp), 'public');
  await mkdir(root);
  await writeFile(join(root, 'index.html'), 'public');
  await writeFile(join(temp, 'private.txt'), 'private');
  await symlink(join(temp, 'private.txt'), join(root, 'outside.txt'));
  await symlink(join(root, 'index.html'), join(root, 'inside.html'));
  assert.equal(await staticFile(root, '/'), join(root, 'index.html'));
  assert.equal(await staticFile(root, '/inside.html'), join(root, 'index.html'));
  await assert.rejects(staticFile(root, '/outside.txt'));
  await assert.rejects(staticFile(root, '/../private.txt'));
});
