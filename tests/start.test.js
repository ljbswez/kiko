import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { acquireLock, fingerprint, runningWorkspace, supportedNode } from '../scripts/start.mjs';

test('one-click startup requires a Node version that supports the native Vite loader', () => {
  for (const version of ['18.20.0', '22.11.0']) assert.equal(supportedNode(version), false);
  for (const version of ['22.12.0', '24.16.0', 'v22.13.1']) assert.equal(supportedNode(version), true);
});

test('simultaneous clicks cannot prepare dependencies twice, and released locks can be reused', async (t) => {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'kiko-start-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const release = await acquireLock(folder);
  assert.equal(typeof release, 'function');
  assert.equal(await acquireLock(folder), null);
  release();
  const next = await acquireLock(folder);
  assert.equal(typeof next, 'function');
  release();
  assert.equal(await acquireLock(folder), null);
  next();
});

test('a stale lock left by a dead startup can be recovered', async (t) => {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'kiko-stale-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await writeFile(path.join(folder, 'start.lock'), JSON.stringify({ pid: 2147483647, token: 'dead' }));
  const release = await acquireLock(folder);
  assert.equal(typeof release, 'function');
  const owner = JSON.parse(await readFile(path.join(folder, 'start.lock'), 'utf8'));
  assert.equal(owner.pid, process.pid);
  release();
});

test('dependency fingerprints change on lock updates and unknown startup state is not reused', async (t) => {
  assert.notEqual(fingerprint('old lock'), fingerprint('new lock'));
  const folder = await mkdtemp(path.join(os.tmpdir(), 'kiko-unknown-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  assert.equal(await runningWorkspace(folder), null);
});
