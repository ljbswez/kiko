import test from 'node:test';
import assert from 'node:assert/strict';
import { line, newProject, importCaptions, exportCaptions } from '../src/editor.js';
import { subtitleStyle } from '../src/formats.js';
import { recommendModel, suggestTerms, packProject, unpackProject, runQueue, transcribeMedia, transcript, isVideo } from '../src/production.js';
import { saveProject } from '../src/storage.js';

test('ASS carries centiseconds, preserves commas, line breaks and style', () => {
  const style = { captionSize: '64', captionPosition: 'top', captionColor: '#102030', captionOutline: 'off' };
  const raw = exportCaptions([line(3599.999, 3600, '夏,空\n天空')], 'ass', { style });
  assert.match(raw, /64,&H00302010.*?,1,0,0,8,60/);
  assert.match(raw, /1:00:00\.00,1:00:00\.01/);
  const [item] = importCaptions(raw, 'ass');
  assert.equal(item.text, '夏,空\n天空');
  assert.equal(item.end, 3600.01);
});

test('ASS ignores override codes and exports untrusted control sequences literally', () => {
  const raw = exportCaptions([line(1, 2, '{\\an7}猫\\N')], 'ass');
  assert.match(raw, /｛\\an7｝猫＼N/);
  assert.equal(importCaptions(raw.replace('｛\\an7｝', '{\\an7}'), 'ass')[0].text, '猫＼N');
  assert.throws(() => importCaptions('[Events]\nDialogue: unknown', 'ass'));
  assert.equal(subtitleStyle({ captionSize: 500, captionColor: 'red; }' }).color, '#ffffff');
});

test('VTT carries to next minute and escapes text, arrows and entities', () => {
  const text = '好き <b> &amp; --> 空\n字幕';
  const raw = exportCaptions([line(59.9999, 61, text)], 'vtt', { style: { captionPosition: 'middle' } });
  assert.match(raw, /00:01:00\.000 --> 00:01:01\.000 line:48%/);
  assert.match(raw, /&lt;b&gt;/);
  assert.equal(importCaptions(raw, 'vtt')[0].text, text);
});

test('VTT supports cue IDs, notes and markup and rejects broken timestamps', () => {
  const raw = 'WEBVTT\n\nNOTE intro\n\na\n00:01.000 --> 00:02.000\n<v a>夏</v>\n';
  assert.equal(importCaptions(raw, 'vtt')[0].text, '夏');
  assert.throws(() => importCaptions(raw.replace('00:01', '00:61'), 'vtt'));
  assert.throws(() => importCaptions(raw.replace('WEBVTT', ''), 'vtt'));
});

test('styled bilingual exports protect against stale translations and preserve original', () => {
  const row = line(1, 2, '雨');
  row.translation = { text: '下雨', sourceText: '雨', source: 'ja', target: 'zh', edited: true };
  const options = { mode: 'bilingual', source: 'ja', target: 'zh' };
  for (const format of ['ass', 'vtt']) {
    assert.equal(importCaptions(exportCaptions([row], format, options), format)[0].text, '雨\n下雨');
    assert.throws(() => exportCaptions([{ ...row, text: '雪' }], format, options));
    assert.equal(row.text, '雨');
  }
});

test('portable project carries media, subtitle style, terms and new identity', async () => {
  const project = newProject();
  project.audioBlob = new Blob([new Uint8Array([0, 255, 1])]);
  project.audioMeta = { name: '夏.webm', size: 3, type: 'video/webm', duration: 1 };
  project.lines = [line(0, 1, '夏')];
  Object.assign(project.settings, { captionSize: '70', exportFormat: 'ass', translationGlossary: '夏=夏天' });
  const file = packProject(project);
  const restored = await unpackProject(file);
  assert.notEqual(restored.id, project.id);
  assert.equal(restored.lines[0].text, '夏');
  assert.deepEqual(restored.settings, project.settings);
  assert.ok(isVideo(restored.audioMeta));
  assert.deepEqual(new Uint8Array(await restored.audioBlob.arrayBuffer()), new Uint8Array([0, 255, 1]));
  await assert.rejects(unpackProject(file.slice(0, -1)), /媒体长度/);
});

test('text-only project supports missing media and rejects damaged containers', async () => {
  const project = newProject();
  const file = packProject(project);
  assert.equal((await unpackProject(file)).audioBlob, null);
  for (const damaged of [new Blob(['oops']), file.slice(0, 16), new Blob([file, 'extra']), new Blob(['wrong', file])]) {
    await assert.rejects(unpackProject(damaged));
  }
});

test('recommendation considers actual model readiness, hardware and duration', () => {
  const models = ['small', 'large-v3', 'large-v3-turbo'].map((id) => ({ id, available: true, profiles: ['standard'] }));
  const hw = { memory_gb: 32, threads: 16 };
  assert.equal(recommendModel(models, [], hw, 40).model, 'large-v3');
  assert.equal(recommendModel(models, [], hw, 300).model, 'large-v3-turbo');
  assert.equal(recommendModel(models, [], { ...hw, memory_gb: 8 }, 40).model, 'small');
  assert.equal(recommendModel(models, [{ id: 'small', state: 'ready' }], hw, 40).model, 'small');
  assert.equal(recommendModel([{ available: false }], [], hw, 0), null);
});

test('term conflicts link to original lines without changing human translations', () => {
  const rows = [line(0, 1, 'トンと東京'), line(1, 2, 'トンも東京')];
  rows[0].translation = { text: '东', edited: true };
  rows[1].translation = { text: '冬' };
  const { suggestions, conflicts } = suggestTerms(rows, 'トン=东');
  assert.deepEqual(suggestions, [['東京', 2]]);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].id, rows[1].id);
  assert.equal(rows[0].translation.text, '东');
  assert.throws(() => suggestTerms(rows, 'トン=东\nトン=冬'));
});

test('clip requests respect capabilities and convert backend milliseconds once', async () => {
  const settings = { model: 'a', searchMode: 'expanded', hotwords: 'hot', profile: 'longform_verified' };
  const engine = { models: [{ id: 'a', profiles: ['longform'], search: false, hotwords: false }] };
  const signal = new AbortController().signal;
  const data = await transcribeMedia('', engine, new Blob(['audio']), 'test.wav', settings, signal, true, async (url, request) => {
    assert.equal(url, '/transcribe');
    assert.equal(request.body.get('profile'), 'longform');
    assert.equal(request.body.get('hotwords'), '');
    assert.equal(request.body.get('search'), 'standard');
    assert.equal(request.body.get('verification_strategy'), null);
    return Response.json({ segments: [{ startMs: 100, endMs: 1325, text: '雨' }] });
  });
  const [row] = transcript(data, 'a').lines;
  assert.equal(row.start, 0.1);
  assert.equal(row.end, 1.325);
});

test('queue isolates errors, skips completed tasks and retries failed tasks', async () => {
  const entries = [{}, {}], calls = [];
  const signal = new AbortController().signal;
  await runQueue(entries, async (item) => {
    calls.push(item);
    if (item === entries[0]) throw new Error('test');
  }, signal, () => {});
  assert.match(entries[0].status, /失败/);
  assert.equal(entries[1].status, '完成');
  await runQueue(entries, async (item) => { calls.push(item); }, signal, () => {});
  assert.deepEqual(calls, [entries[0], entries[1], entries[0]]);
});

test('queue cancellation leaves following files untouched', async () => {
  const entries = [{}, {}], controller = new AbortController();
  await runQueue(entries, async () => { controller.abort(); controller.signal.throwIfAborted(); }, controller.signal, () => {});
  assert.equal(entries[0].status, '已停止');
  assert.equal(entries[1].status, undefined);
});

test('background batch save does not replace active project', async () => {
  const writes = [];
  const db = { transaction() {
    const tx = { objectStore: (name) => ({ put: () => writes.push(name) }) };
    queueMicrotask(() => tx.oncomplete());
    return tx;
  } };
  globalThis.indexedDB = { open() {
    const request = { result: db };
    queueMicrotask(() => request.onsuccess());
    return request;
  } };
  try {
    await saveProject(newProject(), false);
    assert.deepEqual(writes, ['projects', 'summaries']);
    await saveProject(newProject());
    assert.equal(writes.at(-1), 'meta');
  } finally { delete globalThis.indexedDB; }
});
