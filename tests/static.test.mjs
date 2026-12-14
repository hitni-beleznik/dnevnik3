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
  const temp = await mkdtemp(join(tmpdir(), 'dnevnik3-static-'));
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

test('production refuses application test switches before startup', async () => {
  const {assertRuntimeMode}=await import('../packages/domain/test-switches.mjs');
  for (const key of ['DEMO_TEST_PUSH','DEMO_TEST_EID','D3_JISP_TEST_KEYS','D3_TEST_MODE']) {
    assert.throws(()=>assertRuntimeMode({[key]:'1'},false),new RegExp(key));
    assert.doesNotThrow(()=>assertRuntimeMode({[key]:'1'},true));
  }
  assert.throws(()=>assertRuntimeMode({DEMO_TEST_PUSH:'0'},false),/DEMO_TEST_PUSH/);
  assert.doesNotThrow(()=>assertRuntimeMode({DEMO_TEST_PUSH:'',D3_EID_ENABLED:'1'},false));
});

test('the public demo requires explicit decisions for new API routes [BUG-104]', async () => {
  const { demoAllowed,requireDemoDecision } = await import('../apps/api/demo-policy.mjs');
  assert.doesNotThrow(()=>requireDemoDecision('GET','/children'));
  assert.doesNotThrow(()=>requireDemoDecision('POST','/school-office/register/enrol'));
  assert.equal(demoAllowed.has('POST /school-office/register/enrol'),false);
  assert.throws(()=>requireDemoDecision('POST','/children'),/demo decision/);
  assert.throws(()=>requireDemoDecision('GET','/new-route'),/demo decision/);
});
