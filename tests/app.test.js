// Run real application handlers against small DOM fixtures. This checks state
// transitions and DOM replacement boundaries; it is not browser layout/audio QA.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import * as editor from '../src/editor.js';
import { SaveQueue } from '../src/storage.js';

class Element {
  constructor(id, tagName = 'DIV') { this.id = id; this.tagName = tagName; this.dataset = {}; this.value = ''; this.checked = false; this.renders = 0; this.classList = { toggle() {} }; }
  set innerHTML(value) { this.html = value; this.renders++; }
  get innerHTML() { return this.html || ''; }
  matches(selector) { return selector === '[data-text]' && !!this.dataset.text; }
  contains() { return false; }
  setAttribute() {}
  closest() { return { querySelector: () => ({ textContent: '' }) }; }
}
async function fixture({ transcribe, write = async () => {}, saved, navigator, models = [] } = {}) {
  const elements = new Map(); const listeners = new Map();
  const element = (selector) => { if (!elements.has(selector)) elements.set(selector, new Element(selector.slice(1))); return elements.get(selector); };
  element('#volume').value = '0.8'; element('#speed').value = '1'; element('#follow').checked = true;
  const document = {
    querySelector: element, querySelectorAll: () => [], activeElement: new Element('body', 'BODY'),
    addEventListener(type, handler) { const handlers = listeners.get(type) || []; handlers.push(handler); listeners.set(type, handlers); },
  };
  const health = { ok: true, api_version: 4, model_ids: ['large-v3', 'small'], models: ['large-v3', 'small'].map((id) => ({ id, available: true, profiles: ['standard', 'longform'], search: true, hotwords: true })) };
  let source = await readFile(new URL('../src/app.js', import.meta.url), 'utf8');
  source = source.replace(/^import .*;\r?\n/gm, '').replace('import.meta.env.VITE_KIKO_API_URL', 'undefined').replace('initialize().then', 'globalThis.ready = initialize().then');
  const context = vm.createContext({
    ...editor, SaveQueue, document, window: { addEventListener() {} }, navigator, crypto, structuredClone, Blob, FormData, AbortController, AbortSignal,
    URL: { createObjectURL: () => 'blob:test', revokeObjectURL() {} },
    Audio: class { paused = true; volume = 1; playbackRate = 1; duration = NaN; pause() { this.paused = true; } async play() { this.paused = false; } },
    fetch: async (url, options) => url.endsWith('/health') ? { ok: true, json: async () => health } : url.endsWith('/models') ? { ok: true, json: async () => ({ models, cache_dir: '/models', data_dir: '/data', endpoint: 'https://huggingface.co' }) } : transcribe(options),
    saveProject: write, getProject: async () => saved, listProjects: async () => [], getActiveProject: async () => saved?.id, setActiveProject: async () => {},
    setTimeout: (...args) => { const timer = setTimeout(...args); timer.unref(); return timer; }, clearTimeout, setInterval() {}, console,
  });
  vm.runInContext(source + '\nglobalThis.api = { state, saver, recognize, applyResult, restore, action, renderRows, importFile, leaveCurrent, select, checkModelStatus };', context);
  await context.ready;
  return { ...context.api, element, document, async emit(type, target, extra = {}) { for (const handler of listeners.get(type) || []) await handler({ target, ...extra }); } };
}
test('search and caption edits leave the surrounding shell and active caption nodes intact', async () => {
  const app = await fixture(); app.state.project.lines = [editor.line(0, 2, '春風')]; app.renderRows();
  const search = app.element('#search'); search.value = '春'; const shellRenders = app.element('#app').renders;
  await app.emit('input', search); assert.equal(app.element('#app').renders, shellRenders);
  const input = new Element('caption', 'TEXTAREA'); input.dataset.text = app.state.project.lines[0].id; input.value = '春の風'; input.selectionStart = 2;
  const rowRenders = app.element('#rows').renders;
  await app.emit('focusin', input); await app.emit('input', input);
  input.value = '春の風が'; await app.emit('input', input);
  assert.equal(app.element('#rows').renders, rowRenders);
  assert.equal(app.state.history.past.length, 1); assert.equal(app.state.project.lines[0].text, '春の風が');
  app.restore('undo'); assert.equal(app.state.project.lines[0].text, '春風'); await app.saver.flush();
});
test('late recognition results preserve edits, convert milliseconds and remain undoable', async () => {
  let finish; const app = await fixture({ transcribe: () => new Promise((resolve) => { finish = resolve; }) });
  const item = editor.line(0, 2, '原文'); app.state.project.lines = [item]; app.select(item.id);
  app.state.project.audioBlob = new Blob(['audio']); app.state.project.audioMeta = { name: 'test.wav' };
  const running = app.recognize();
  const input = new Element('caption', 'TEXTAREA'); input.dataset.text = item.id; input.value = '手動修正'; input.selectionStart = 2;
  await app.emit('input', input);
  finish({ ok: true, json: async () => ({ segments: [{ startMs: 1250, endMs: 2500, text: '認識候補' }], quality_checks: [{ startMs: 1250, endMs: 2500 }] }) });
  await running;
  assert.equal(app.state.project.lines[0].text, '手動修正');
  assert.equal(app.state.project.pendingResult.lines[0].start, 1.25);
  await app.action('apply-result'); assert.equal(app.state.project.lines[0].text, '認識候補');
  app.restore('undo'); assert.equal(app.state.project.lines[0].text, '手動修正');
  assert.equal(app.state.project.pendingResult.lines[0].text, '認識候補'); await app.saver.flush();
});
test('recognition audit is restored with undo and redo', async () => {
  const app = await fixture(); app.state.project.lines = [editor.line(0, 1, '旧')]; app.state.project.qualityChecks = [{ selected: 'old' }];
  app.applyResult({ lines: [editor.line(0, 1, '新')], qualityChecks: [{ selected: 'new' }] });
  app.restore('undo'); assert.equal(app.state.project.qualityChecks[0].selected, 'old');
  app.restore('redo'); assert.equal(app.state.project.qualityChecks[0].selected, 'new'); await app.saver.flush();
});
test('IME composition does not trigger keyboard commands', async () => {
  const app = await fixture(); const name = app.state.project.id;
  await app.emit('keydown', new Element('input', 'TEXTAREA'), { key: 's', ctrlKey: true, isComposing: true, preventDefault() { assert.fail('composition intercepted'); } });
  assert.equal(app.state.project.id, name); assert.equal(app.saver.pending, null);
});
test('save failure prevents project switching and retains the draft', async () => {
  const app = await fixture({ write: async () => { throw new Error('quota'); } });
  app.state.project.lines = [editor.line(0, 1, '大切な文章')]; app.saver.schedule(app.state.project);
  assert.equal(await app.leaveCurrent(), false); const id = app.state.project.id;
  await app.action('new'); assert.equal(app.state.project.id, id); assert.equal(app.saver.pending.lines[0].text, '大切な文章');
});
test('saved audio and transcript restore as one project', async () => {
  const project = editor.newProject(); project.lines = [editor.line(3, 5, '復元')]; project.audioBlob = new Blob(['audio']); project.audioMeta = { name: 'saved.wav', size: 5 };
  const app = await fixture({ saved: project });
  assert.equal(app.state.project.id, project.id); assert.equal(app.state.project.lines[0].text, '復元'); assert.ok(app.state.audio);
  assert.equal(app.element('#audio-name').textContent, 'saved.wav');
});
test('segment audition stops at its end and looping restarts even at audio end', async () => {
  const project = editor.newProject(); project.lines = [editor.line(1, 2, '回聴')]; project.audioBlob = new Blob(['audio']); project.audioMeta = { name: 'saved.wav', size: 5 };
  const app = await fixture({ saved: project }); const audio = app.state.audio; audio.duration = 2;
  await app.action('audition'); assert.equal(audio.currentTime, 1); assert.equal(audio.paused, false);
  audio.currentTime = 2; audio.ontimeupdate(); assert.equal(audio.paused, true);
  app.element('#loop').checked = true; await app.action('audition');
  audio.currentTime = 2; audio.onended(); assert.equal(audio.currentTime, 1); assert.equal(audio.paused, false);
});
test('stop waiting aborts the request and leaves current text intact', async () => {
  const app = await fixture({ transcribe: ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))) });
  app.state.project.lines = [editor.line(0, 1, '保留')]; app.state.project.audioBlob = new Blob(['audio']); app.state.project.audioMeta = { name: 'test.wav' };
  const running = app.recognize(); await app.action('stop'); await running;
  assert.equal(app.state.job, null); assert.equal(app.state.project.lines[0].text, '保留');
  assert.match(app.element('#job-status').textContent, /服务器可能仍在处理/);
});
test('a second tab stays read-only when the browser editor lock is held', async () => {
  const app = await fixture({ navigator: { locks: { request: async (_name, _options, callback) => callback(null) } } });
  assert.equal(app.element('#app').inert, true); assert.match(app.element('#notice').textContent, /另一个标签页/);
  await app.action('save'); assert.equal(app.saver.pending, null);
});

test('model status polling preserves editor nodes and escapes download errors', async () => {
  const app = await fixture({ models: [{ id: 'small', state: 'error', error: '<script>unsafe</script>', source_url: 'https://huggingface.co/Systran/faster-whisper-small' }] });
  const before = app.element('#rows').renders;
  const controls = app.element('#model-controls').renders;
  await app.checkModelStatus();
  assert.equal(app.element('#rows').renders, before);
  assert.equal(app.element('#model-controls').renders, controls);
  assert.match(app.element('#model-downloads').innerHTML, /重试下载/);
  assert.match(app.element('#model-downloads').innerHTML, /&lt;script&gt;/);
  await app.action('quick-model');
  assert.equal(app.state.project.settings.model, 'small');
  await app.saver.flush();
});
