import test from 'node:test';
import assert from 'node:assert/strict';
import { SaveQueue } from '../src/storage.js';

test('save queue coalesces edits and snapshots mutable data', async () => {
  const writes = []; const queue = new SaveQueue(async (value) => writes.push(value), () => {}, 10000);
  const project = { id: 'a', text: 'one' }; queue.schedule(project); project.text = 'two';
  await queue.flush(); assert.equal(writes[0].text, 'one');
  queue.schedule({ id: 'a', text: 'three' }); queue.schedule({ id: 'a', text: 'four' });
  await queue.flush(); assert.equal(writes.length, 2); assert.equal(writes[1].text, 'four');
});
test('edits arriving during a slow write are serialized and flushed before switching', async () => {
  let finish; const writes = []; let active = 0;
  const queue = new SaveQueue(async (value) => {
    active++; assert.equal(active, 1); writes.push(value.text);
    if (writes.length === 1) await new Promise((resolve) => { finish = resolve; });
    active--;
  }, () => {}, 10000);
  queue.schedule({ text: 'old' }); const first = queue.flush();
  queue.schedule({ text: 'new' }); const second = queue.flush();
  finish(); await Promise.all([first, second]);
  assert.deepEqual(writes, ['old', 'new']); assert.equal(queue.pending, null);
  // Clear the debounce callback left by a schedule during the write.
  await queue.flush();
});
test('failed saves retain the newest draft and support explicit retry', async () => {
  let fail = true; let rejectWrite; const writes = []; const statuses = [];
  const queue = new SaveQueue(async (value) => {
    if (fail) await new Promise((_, reject) => { rejectWrite = reject; });
    writes.push(value.text);
  }, (status) => statuses.push(status), 10000);
  queue.schedule({ text: 'old' }); const pending = queue.flush(); queue.schedule({ text: 'latest' });
  rejectWrite(new Error('quota')); await assert.rejects(pending, /quota/);
  assert.equal(queue.pending.text, 'latest'); assert.equal(statuses.at(-1), 'error');
  fail = false; await queue.flush(); assert.deepEqual(writes, ['latest']); assert.equal(statuses.at(-1), 'saved');
});
