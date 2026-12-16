// Run real application handlers against small DOM fixtures. This checks state
// transitions and DOM replacement boundaries; it is not browser layout/audio QA.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import * as editor from '../src/editor.js';
import * as production from '../src/production.js';
import * as audioTools from '../src/audio.js';
import * as workflow from '../src/workflow.js';
import { SaveQueue } from '../src/storage.js';

class Element {
  constructor(id, tagName = 'DIV') { this.id = id; this.tagName = tagName; this.dataset = {}; this.value = ''; this.checked = false; this.renders = 0; this.classList = { toggle() {} }; }
  set innerHTML(value) { this.html = value; this.renders++; }
  get innerHTML() { return this.html || ''; }
  matches(selector) { return selector === '[data-text]' && !!this.dataset.text; }
  contains() { return false; }
  setAttribute() {}
  scrollIntoView() {}
  closest() { return { querySelector: () => ({ textContent: '' }) }; }
}
async function fixture({ transcribe, translate, confirm = () => false, write = async () => {}, saved, navigator, host, models = [] } = {}) {
  const elements = new Map(); const listeners = new Map();
  const downloads = [], blobs = new Map();
  const element = (selector) => { if (!elements.has(selector)) elements.set(selector, new Element(selector.slice(1))); return elements.get(selector); };
  element('#volume').value = '0.8'; element('#speed').value = '1'; element('#follow').checked = true;
  const document = {
    body: { append() {} },
    createElement: () => ({ click() { downloads.push({ name: this.download, blob: blobs.get(this.href) }); }, remove() {} }),
    querySelector: element, querySelectorAll: () => [], activeElement: new Element('body', 'BODY'),
    addEventListener(type, handler) { const handlers = listeners.get(type) || []; handlers.push(handler); listeners.set(type, handlers); },
  };
  const health = { ok: true, api_version: 8, model_ids: ['large-v3', 'small'], models: ['large-v3', 'small'].map((id) => ({ id, available: true, profiles: ['standard', 'longform'], search: true, hotwords: true })) };
  let source = await readFile(new URL('../src/app.js', import.meta.url), 'utf8');
  source = source.replace(/^import .*;\r?\n/gm, '').replace('import.meta.env.VITE_KIKO_API_URL', 'undefined').replace('initialize().then', 'globalThis.ready = initialize().then');
  const context = vm.createContext({
    ...editor, ...workflow, ...audioTools, ...production,
    studioMarkup: '', studioMenu: '', videoMarkup: '',
    createStudio: () => ({ reset() {}, refresh() {}, preview() {}, updateModels() {} }), timelineMarkup: '', decodeTrack: async () => null,
    createTimeline: () => ({ draw() {}, sync() {}, reset() {}, focus() {} }), DOMException, SaveQueue, document, window: { chrome: { webview: host }, confirm, addEventListener() {} }, navigator, crypto, structuredClone, Blob, FormData, AbortController, AbortSignal,
    URL: { createObjectURL(blob) { const url = 'blob:test-' + blobs.size; blobs.set(url, blob); return url; }, revokeObjectURL() {} },
    Audio: class { paused = true; volume = 1; playbackRate = 1; duration = NaN; pause() { this.paused = true; } async play() { this.paused = false; } },
    fetch: async (url, options) => url.endsWith('/health') ? { ok: true, json: async () => health } : url.endsWith('/models') ? { ok: true, json: async () => ({ models, translation: { available: true, models: [{ id: 'sakura-galtransl-7b-v3.7', state: 'ready', available: true, context: true, glossary: true }, { id: 'm2m100-418m-int8', state: 'ready', available: true }] }, cache_dir: '/models', data_dir: '/data', endpoint: 'https://huggingface.co' }) } : url.endsWith('/translate') ? translate(options) : transcribe(options),
    saveProject: write, getProject: async () => saved, listProjects: async () => [], getActiveProject: async () => saved?.id, setActiveProject: async () => {},
    setTimeout: (...args) => { const timer = setTimeout(...args); timer.unref(); return timer; }, clearTimeout, setInterval() {}, console,
  });
  vm.runInContext(source + '\nglobalThis.api = { state, saver, recognize, translateLines, applyResult, restore, action, renderRows, importFiles, leaveCurrent, select, checkModelStatus };', context);
  await context.ready;
  return { ...context.api, downloads, element, document, async emit(type, target, extra = {}) { for (const handler of listeners.get(type) || []) await handler({ target, ...extra }); } };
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
test('translation applies without replacing originals or timings and supports undo', async () => {
  const app = await fixture({ translate: async ({ body }) => ({ ok: true, json: async () => ({ lines: JSON.parse(body).lines.map((item) => ({ ...item, translation: '中文译文' })) }) }) });
  const item = editor.line(1.25, 2.5, '日本語'); app.state.project.lines = [item];
  await app.translateLines(); assert.equal(app.state.project.lines[0].text, '日本語');
  assert.equal(app.state.project.lines[0].translation.text, '中文译文'); assert.equal(app.state.project.lines[0].start, 1.25);
  app.restore('undo'); assert.equal(app.state.project.lines[0].translation, undefined);
  app.restore('redo'); assert.equal(app.state.project.lines[0].translation.text, '中文译文'); await app.saver.flush();
});

test('projects saved before translation was added receive usable language defaults', async () => {
  const saved = editor.newProject(); delete saved.settings.translationSource; delete saved.settings.translationTarget;
  saved.lines = [editor.line(0, 1, '日本語')];
  const app = await fixture({ saved });
  assert.equal(app.state.project.settings.translationSource, 'ja');
  assert.equal(app.state.project.settings.translationTarget, 'zh');
  assert.equal(app.element('#translate').disabled, false);
});

test('translation leaves edits made during inference intact and blocks project switching', async () => {
  let finish; let request;
  const app = await fixture({ translate: ({ body }) => { request = JSON.parse(body); return new Promise((resolve) => { finish = resolve; }); } });
  app.state.project.lines = [editor.line(0, 1, '原文')]; const running = app.translateLines();
  assert.equal(await app.leaveCurrent(), false);
  app.state.project.lines[0].text = '手动修正';
  finish({ ok: true, json: async () => ({ lines: request.lines.map((item) => ({ ...item, translation: '旧原文译文' })) }) });
  await running; assert.equal(app.state.project.lines[0].text, '手动修正');
  assert.equal(app.state.project.lines[0].translation, undefined);
  assert.match(app.element('#translation-job-status').textContent, /跳过 1 句/);
});

test('translation cancellation and batch errors preserve previous translations', async () => {
  let calls = 0;
  const app = await fixture({ translate: async ({ body }) => { calls++; return calls === 1 ? { ok: true, json: async () => ({ lines: JSON.parse(body).lines.map((item) => ({ ...item, translation: '第一批' })) }) } : { ok: false, json: async () => ({ detail: '模拟错误' }) }; } });
  app.state.project.lines = Array.from({ length: 9 }, () => editor.line(0, 1, '原文'));
  await app.translateLines(); assert.equal(calls, 2);
  assert.ok(app.state.project.lines.slice(0, 8).every((item) => item.translation?.text === '第一批'));
  assert.equal(app.state.project.lines[8].translation, undefined);
  assert.match(app.element('#translation-job-status').textContent, /已保存 8 句/);
  const cancelled = await fixture({ translate: ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))) });
  cancelled.state.project.lines = [editor.line(0, 1, '保留')]; const running = cancelled.translateLines();
  await cancelled.action('translation-stop'); await running;
  assert.equal(cancelled.state.translationJob, null); assert.equal(cancelled.state.project.lines[0].translation, undefined);
});

test('manual translation edits are saved and undo independently from original edits', async () => {
  const app = await fixture(); const item = editor.line(0, 1, '原文');
  item.translation = { text: '译文', sourceText: '原文', source: 'ja', target: 'zh', model: 'test' };
  app.state.project.lines = [item]; const input = new Element('translation', 'TEXTAREA'); input.dataset.translation = item.id; input.value = '手工译文';
  await app.emit('input', input); assert.equal(item.translation.text, '手工译文'); assert.equal(item.text, '原文');
  app.restore('undo'); assert.equal(app.state.project.lines[0].translation.text, '译文'); await app.saver.flush();
});

test('failed later batches resume from a saved backup and persist before the next request', async () => {
  let persisted; let calls = 0;
  const app = await fixture({ write: async (project) => { persisted = structuredClone(project); }, translate: async ({ body }) => {
    calls++;
    if (calls === 2) { assert.equal(persisted.lines.filter((item) => item.translation).length, 8); return { ok: false, json: async () => ({ detail: 'temporary failure' }) }; }
    return { ok: true, json: async () => ({ lines: JSON.parse(body).lines.map((item) => ({ ...item, translation: '已译' })) }) };
  } });
  app.state.project.lines = Array.from({ length: 9 }, (_, i) => editor.line(i, i + 1, `原文${i}`));
  await app.translateLines();
  const backup = editor.parseProject(JSON.stringify(editor.portableProject(persisted)));
  let sent;
  const reopened = await fixture({ saved: backup, translate: async ({ body }) => {
    sent = JSON.parse(body); return { ok: true, json: async () => ({ lines: sent.lines.map((item) => ({ ...item, translation: '继续译文' })) }) };
  } });
  await reopened.translateLines(); assert.equal(sent.lines.length, 1); assert.equal(sent.lines[0].text, '原文8');
  assert.equal(reopened.state.project.lines.filter((item) => item.translation).length, 9);
});

test('translation completion preserves focused editing nodes until focus leaves the editor', async () => {
  const app = await fixture({ translate: async ({ body }) => ({ ok: true, json: async () => ({ lines: JSON.parse(body).lines.map((item) => ({ ...item, translation: '译文' })) }) }) });
  app.state.project.lines = [editor.line(0, 1, '日本語')]; app.renderRows();
  const input = new Element('caption', 'TEXTAREA'); input.dataset.text = app.state.project.lines[0].id;
  app.document.activeElement = input; const renders = app.element('#rows').renders;
  await app.translateLines(); assert.equal(app.element('#rows').renders, renders); assert.equal(app.state.deferredRows, true);
  app.document.activeElement = new Element('body', 'BODY'); await app.emit('focusout', input);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(app.element('#rows').renders > renders); assert.equal(app.state.deferredRows, false);
});

test('explicit translation review accepts the current context and source edits invalidate it again', async () => {
  const app = await fixture(); const item = editor.line(0, 1, '今日は晴れ');
  item.translation = { text: '今天晴天', sourceText: '旧原文', source: 'ja', target: 'zh', model: 'manual', edited: true };
  app.state.project.lines = [item]; app.select(item.id);
  const checkbox = app.element('#translation-reviewed'); checkbox.checked = true; await app.emit('change', checkbox);
  assert.equal(item.translation.reviewed, true);
  assert.equal(editor.exportCaptions(app.state.project.lines, 'txt', { mode: 'translated' }), '今天晴天\n');
  const input = new Element('caption', 'TEXTAREA'); input.dataset.text = item.id; input.value = '明日は雨';
  await app.emit('input', input);
  assert.throws(() => editor.exportCaptions(app.state.project.lines, 'txt', { mode: 'translated' }), /原文已修改/);
  await app.saver.flush();
});

test('new recognition retains existing translations as a draft until explicitly adopted', async () => {
  const app = await fixture({ transcribe: async () => ({ ok: true, json: async () => ({ engine: 'faster-whisper', segments: [{ text: '新结果', startMs: 1000, endMs: 2000, confidence: -1.2 }] }) }) });
  const item = editor.line(0, 1, '旧原文'); item.translation = { text: '旧译文' }; app.state.project.lines = [item];
  app.state.project.audioBlob = new Blob(['audio']); app.state.project.audioMeta = { name: 'test.wav' };
  await app.recognize(); assert.equal(app.state.project.lines[0].translation.text, '旧译文');
  assert.equal(app.state.project.pendingResult.lines[0].recognition.kind, 'avg_logprob');
  assert.equal(app.state.project.pendingResult.lines[0].recognition.confidence, -1.2);
  await app.saver.flush();
});

test('saving failure stops further batches and keeps a recoverable in-memory draft', async () => {
  let calls = 0;
  const app = await fixture({ write: async () => { throw new Error('disk full'); }, translate: async ({ body }) => {
    calls++; return { ok: true, json: async () => ({ lines: JSON.parse(body).lines.map((item) => ({ ...item, translation: '译文' })) }) };
  } });
  app.state.project.lines = Array.from({ length: 9 }, (_, i) => editor.line(i, i + 1, '原文'));
  await app.translateLines(); assert.equal(calls, 1); assert.equal(app.state.save, 'error');
  assert.equal(app.state.project.lines.filter((item) => item.translation).length, 8);
  assert.equal(app.saver.pending.lines.filter((item) => item.translation).length, 8);
  assert.match(app.element('#translation-job-status').textContent, /请先备份/);
});

test('stage review buttons navigate pending rows without treating manual edits as confirmation', async () => {
  const app = await fixture(); const first = editor.line(0, 1, '原文一'); const second = editor.line(1, 2, '原文二');
  first.reviewed = true; first.translation = { text: '译文', sourceText: first.text, source: 'ja', target: 'zh', model: 'manual', edited: true };
  app.state.project.lines = [first, second];
  await app.action('review-source'); assert.equal(app.state.selected, second.id);
  await app.action('review-translation'); assert.equal(app.state.selected, first.id);
  assert.equal(first.translation.reviewed, undefined);
  await app.action('review-translation'); assert.equal(app.state.selected, second.id);
  await app.action('review-all'); assert.equal(app.state.qualityFilter, '');
});

test('a failed or untranslatable row can receive a manual translation without a model result', async () => {
  const app = await fixture(); app.state.project.lines = [editor.line(0, 1, 'ラララ')];
  app.select(app.state.project.lines[0].id); await app.action('translation-manual');
  assert.equal(app.state.project.lines[0].translation.edited, true);
  assert.equal(app.state.project.lines[0].translation.model, 'manual');
  app.restore('undo'); assert.equal(app.state.project.lines[0].translation, undefined); await app.saver.flush();
});

test('Sakura requests include terms and neighboring lines while keeping original IDs', async () => {
  let sent;
  const app = await fixture({ translate: async ({ body }) => { sent = JSON.parse(body); return { ok: true, json: async () => ({ lines: sent.lines.map((item) => ({ ...item, translation: '译文', warnings: ['核对数字'] })) }) }; } });
  app.state.project.lines = Array.from({ length: 5 }, (_, i) => editor.line(i, i + 1, `原文${i}`));
  app.state.project.settings.translationGlossary = '美咲=美咲 #女角色';
  app.select(app.state.project.lines[2].id); await app.translateLines(true);
  assert.equal(sent.model, 'sakura-galtransl-7b-v3.7');
  assert.equal(sent.refresh, true);
  assert.deepEqual(sent.before.map((item) => item.text), ['原文0', '原文1']);
  assert.deepEqual(sent.after.map((item) => item.text), ['原文3', '原文4']);
  assert.equal(sent.glossary[0].source, '美咲'); assert.equal(sent.lines[0].id, app.state.project.lines[2].id);
  assert.equal(app.state.project.lines[2].translation.warnings[0], '核对数字'); await app.saver.flush();
});

test('changes to a context line prevent stale contextual translations from being applied', async () => {
  let finish; let sent;
  const app = await fixture({ translate: ({ body }) => { sent = JSON.parse(body); return new Promise((resolve) => { finish = resolve; }); } });
  app.state.project.lines = [editor.line(0, 1, '彼女は美咲だ。'), editor.line(1, 2, '鍵を忘れた。')];
  app.select(app.state.project.lines[1].id); const running = app.translateLines(true);
  app.state.project.lines[0].text = '彼は太郎だ。';
  finish({ ok: true, json: async () => ({ lines: sent.lines.map((item) => ({ ...item, translation: '她忘了钥匙。' })) }) });
  await running; assert.equal(app.state.project.lines[1].translation, undefined);
  assert.match(app.element('#translation-job-status').textContent, /跳过 1 句/);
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
test('a paired import validates both files before replacing the active project', async () => {
  const saved = editor.newProject(); saved.lines = [editor.line(0, 1, '原有字幕')];
  const app = await fixture({ saved });
  const audio = new File(['audio'], 'song.mp3', { type: 'audio/mpeg' });
  const invalid = new File(['unreadable'], 'song.lrc');
  await app.importFiles([audio, invalid]);
  assert.equal(app.state.project.id, saved.id); assert.equal(app.state.project.lines[0].text, '原有字幕');
  await app.importFiles([audio, new File(['audio'], 'other.wav')]);
  assert.equal(app.state.project.id, saved.id);
  await app.importFiles([new File(['[00:01.50]歌'], 'song.lrc'), audio]);
  assert.notEqual(app.state.project.id, saved.id); assert.equal(app.state.project.audioBlob, audio);
  assert.equal(app.state.project.lines[0].start, 1.5); assert.equal(app.state.project.lines[0].text, '歌');
  await app.saver.flush();
});
test('keyboard navigation and the inspector use only matching rows', async () => {
  const app = await fixture();
  const lines = ['朝', '歌一', '昼', '歌二'].map((text, index) => editor.line(index, index + 1, text));
  app.state.project.lines = lines; app.select(lines[0].id);
  const search = app.element('#search'); search.value = '歌'; await app.emit('input', search);
  assert.equal(app.state.selected, lines[1].id);
  await app.emit('keydown', search, { key: 'ArrowDown', altKey: true, preventDefault() {} });
  assert.equal(app.state.selected, lines[3].id); assert.equal(app.state.current, 3);
  search.value = '不存在'; await app.emit('input', search);
  assert.equal(app.state.selected, null); await app.action('delete'); assert.equal(lines.length, 4);
  await app.action('review-all'); assert.equal(app.state.selected, lines[0].id);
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

function translatedResponse(body) {
  return { ok: true, json: async () => ({ lines: JSON.parse(body).lines.map((item) => ({ ...item, translation: '机器译文' })) }) };
}

test('a neighboring punctuation edit never authorizes overwriting the confirmed manual translation', async () => {
  const requests = [];
  const app = await fixture({ translate: async ({ body }) => { requests.push(JSON.parse(body).lines); return translatedResponse(body); } });
  const one = editor.line(0, 2, '明日は雨。'); const two = editor.line(2, 4, 'はい。');
  one.translation = { text: '人工译文', sourceText: one.text, source: 'ja', target: 'zh', model: 'manual', edited: true };
  app.state.project.lines = [one, two]; app.select(one.id);
  const checkbox = app.element('#translation-reviewed'); checkbox.checked = true; await app.emit('change', checkbox);
  two.text = 'はい！'; app.renderRows();
  await app.action('process');
  assert.deepEqual(requests.map((batch) => batch.map((row) => row.id)), [[two.id]]);
  assert.equal(app.state.project.lines[0].translation.text, '人工译文');
  assert.equal(app.state.audit.protectedPending, 1);
  await app.action('export');
  assert.equal(app.state.selected, one.id);
  assert.match(app.element('#notice').textContent, /人工译文 1 句/);
  await app.translateLines(true); assert.equal(requests.length, 1);
  checkbox.checked = true; await app.emit('change', checkbox);
  assert.equal(app.state.audit.blockers.length, 0);
});

test('manual edits survive source and direction changes unless explicitly replaced', async () => {
  let confirmed = false; let calls = 0;
  const app = await fixture({ confirm: () => confirmed, translate: async ({ body }) => { calls++; return translatedResponse(body); } });
  const item = editor.line(0, 2, '編集後');
  item.translation = { text: '自行修改', sourceText: '編集前', source: 'ja', target: 'en', model: 'manual', edited: true };
  app.state.project.lines = [item]; app.select(item.id);
  await app.translateLines(); await app.translateLines(true); assert.equal(calls, 0);
  confirmed = true; await app.translateLines(true);
  assert.equal(app.state.project.lines[0].translation.text, '机器译文');
  app.restore('undo'); assert.equal(app.state.project.lines[0].translation.text, '自行修改');
});

test('output choices survive saving, reloading, JSON transfer and old project migration', async () => {
  let saved;
  const app = await fixture({ write: async (value) => { saved = value; } });
  await app.action('demo');
  for (const [id, value] of [['export-content','translated'], ['export-format','txt']]) {
    const input = app.element('#' + id); input.value = value; await app.emit('change', input);
  }
  await app.saver.flush();
  const restored = editor.parseProject(JSON.stringify(editor.portableProject(saved)));
  for (const project of [saved, restored]) {
    const other = await fixture({ saved: project });
    assert.equal(other.element('#export-content').value, 'translated');
    assert.equal(other.element('#export-format').value, 'txt');
  }
  delete saved.settings.exportContent; delete saved.settings.exportFormat;
  const legacy = editor.parseProject(JSON.stringify(editor.portableProject(saved)));
  assert.equal(legacy.settings.exportContent, 'original'); assert.equal(legacy.settings.exportFormat, 'lrc');
  const old = await fixture({ saved });
  assert.equal(old.element('#export-content').value, 'original');
  assert.doesNotMatch(old.element('#quality-summary').textContent, /译文/);
});

test('large Kiko backups round-trip through the UI while oversized subtitles stay blocked', async () => {
  const project = editor.newProject();
  project.lines = Array.from({ length: 20000 }, (_, i) => editor.line(i, i + 1, 'あ'.repeat(170)));
  project.lines[0].translation = { text: '已复核', sourceText: project.lines[0].text, source: 'ja', target: 'zh', edited: true, reviewed: true };
  const file = new File([JSON.stringify(editor.portableProject(project))], 'large.kiko.json');
  assert.ok(file.size > 10 * 1048576);
  const app = await fixture();
  await app.importFiles([file]); await app.saver.flush();
  assert.equal(app.state.project.lines.length, 20000);
  assert.equal(app.state.project.lines[0].translation.reviewed, true);
  await app.importFiles([new File([file], 'large.srt')]);
  assert.match(app.element('#notice').textContent, /10 MB/);
  assert.equal(app.state.project.lines.length, 20000);
});

const readyWhisper = [{ id: 'large-v3', state: 'ready' }];
const audioFile = () => new File(['audio'], 'demo.mp3', { type: 'audio/mpeg' });
const speechResult = (segments = [{ startMs: 0, endMs: 1000, text: '明日' }]) =>
  ({ ok: true, json: async () => ({ segments }) });

test('one click saves ASR before translation, resumes without retranscribing, and stops on save failure', async () => {
  let saved; let translated = 0; let recognized = 0;
  const options = { models: readyWhisper, transcribe: async () => { recognized++; return speechResult(); },
    translate: async ({ body }) => {
      translated++; assert.equal(saved.lines[0].text, '明日');
      if (translated === 1) return { ok: false, json: async () => ({ detail: '稍后重试' }) };
      return translatedResponse(body);
    }, write: async (value) => { saved = value; } };
  const app = await fixture(options); await app.importFiles([audioFile()]);
  await app.action('process'); assert.equal(translated, 1); assert.equal(saved.lines.length, 1);
  await app.action('process'); assert.equal(recognized, 1); assert.equal(saved.lines[0].translation.text, '机器译文');
  const broken = await fixture({ ...options, write: async () => { throw new Error('full'); } });
  await broken.importFiles([audioFile()]); await broken.action('process');
  assert.equal(translated, 2); assert.match(broken.state.taskMessage, /保存失败/);
});

test('one click skips translation for empty speech, late candidates and original-only projects', async () => {
  let calls = 0;
  for (const mode of ['empty', 'conflict', 'original']) {
    const app = await fixture({ models: readyWhisper, transcribe: async () => {
      if (mode === 'conflict') app.state.project.lines.push(editor.line(0, 1, '手工'));
      return speechResult(mode === 'empty' ? [] : undefined);
    }, translate: async () => { calls++; } });
    await app.importFiles([audioFile()]);
    if (mode === 'original') app.state.project.settings.exportContent = 'original';
    await app.action('process'); assert.equal(calls, 0);
    if (mode === 'conflict') assert.equal(app.state.project.lines[0].text, '手工');
    if (mode === 'original') assert.equal(app.state.project.lines[0].text, '明日');
  }
});

async function clipFixture(transcribe) {
  const saved = editor.newProject();
  saved.audioBlob = audioFile(); saved.audioMeta = { name: 'test.mp3', size: 5, duration: 5 };
  saved.lines = [editor.line(1, 2.5, '元の文'), editor.line(3, 5, '次')];
  saved.lines[0].translation = { text: '原句', sourceText: '元の文', source: 'ja', target: 'zh', edited: true, model: 'manual', reviewed: true };
  const app = await fixture({ saved, transcribe });
  app.state.track = { pcm: new Int16Array(80000), duration: 5 };
  return app;
}
const clipResponse = (text = '修正') => ({ ok: true, json: async () => ({ engine: 'faster-whisper',
  segments: [{ text, startMs: 0, endMs: 1000, words: [{ text, startMs: 0, endMs: 1000 }] }] }) });

test('local recognition sends a short WAV and only updates the original target after explicit adoption', async () => {
  let sent;
  const app = await clipFixture(async ({ body }) => { sent = body; return clipResponse(); });
  const { project } = app.state;
  const before = structuredClone(project.lines);
  await app.action('recognize-clip');
  assert.equal(sent.get('audio').size, 48044);
  assert.equal(sent.get('audio').name, 'clip.wav');
  assert.equal(sent.get('profile'), 'standard');
  assert.deepEqual(project.lines, before);
  assert.equal(app.state.clip.candidate.text, '修正');
  app.select(project.lines[1].id);
  await app.action('apply-clip');
  assert.equal(project.lines[0].text, '修正');
  assert.equal(project.lines[0].words[0].startMs, 1000);
  assert.equal(project.lines[0].end, 2.5);
  assert.deepEqual(project.lines[0].translation, before[0].translation);
  assert.equal(editor.translationCurrent(project.lines[0]), false);
  assert.deepEqual(project.lines[1], before[1]);
  app.restore('undo'); assert.deepEqual(project.lines, before);
  app.restore('redo'); assert.equal(project.lines[0].text, '修正');
  await app.saver.flush();
});

test('edits in flight and edits after preview both invalidate a local result', async () => {
  let finish;
  const app = await clipFixture(() => new Promise((resolve) => { finish = resolve; }));
  const item = app.state.project.lines[0];
  const request = app.action('recognize-clip');
  item.text = '手動'; finish(clipResponse()); await request;
  assert.equal(app.state.clip, null);
  assert.match(app.state.clipMessage, /改变/);
  const retry = app.action('recognize-clip'); finish(clipResponse()); await retry;
  item.end = 2; await app.action('apply-clip');
  assert.equal(item.text, '手動'); assert.equal(item.end, 2); assert.equal(app.state.clip, null);
});

test('empty, cancelled and discarded local results never erase a caption', async () => {
  for (const mode of ['empty', 'stop', 'discard']) {
    const app = await clipFixture(async () => clipResponse(mode === 'empty' ? ' ' : '変更'));
    const request = app.action('recognize-clip');
    if (mode === 'stop') await app.action('stop');
    await request;
    if (mode === 'discard') await app.action('discard-clip');
    assert.equal(app.state.clip, null);
    assert.equal(app.state.project.lines[0].text, '元の文');
    assert.equal(app.state.history.past.length, 0);
    assert.equal(app.state.job, null);
  }
});

test('difficult navigation resets other filters and seeks in priority order with wraparound', async () => {
  const app = await fixture();
  const weak = editor.line(1, 3, '低信頼');
  weak.recognition = { sourceText: weak.text, kind: 'avg_logprob', confidence: -1.1 };
  const empty = editor.line(7, 8);
  app.state.project.lines = [editor.line(0, 1, '普通'), weak, empty];
  app.state.query = '普通';
  for (const target of [empty, weak, empty]) {
    await app.action('review-difficult');
    assert.equal(app.state.selected, target.id);
    assert.equal(app.state.current, target.start);
    assert.equal(app.state.query, '');
    assert.match(app.element('#visible-count').textContent, /匹配 2 句/);
  }
});

test('export buttons send usable ASS, VTT and Kiko files to the browser', async () => {
  const app = await fixture();
  const project = app.state.project;
  project.name = '字幕';
  project.settings.exportContent = 'original';
  project.lines = [editor.line(1, 2, '桜')];
  for (const format of ['ass', 'vtt']) {
    project.settings.exportFormat = format;
    await app.action('export');
    const download = app.downloads.pop();
    assert.equal(download.name, '字幕.' + format);
    assert.equal(editor.importCaptions(await download.blob.text(), format)[0].text, '桜');
  }
  await app.action('project-file');
  const file = app.downloads.pop();
  assert.equal(file.name, '字幕.kiko');
  assert.equal((await production.unpackProject(file.blob)).lines[0].text, '桜');
});

test('desktop close waits for save and asks for confirmation when persistence fails', async () => {
  const events = [];
  let receive;
  let fail = false;
  const host = { postMessage: (msg) => events.push(msg), addEventListener(type, callback) { receive = callback; } };
  const app = await fixture({ host, write: async () => { if (fail) throw new Error('disk full'); events.push('written'); } });
  app.saver.schedule(app.state.project);
  await receive({ data: 'closing' });
  assert.deepEqual(events, ['ready', 'written', 'saved']);
  fail = true;
  app.saver.schedule(app.state.project);
  await receive({ data: 'closing' });
  assert.equal(events.at(-1), 'busy');
});
