import test from 'node:test';
import assert from 'node:assert/strict';
import { line, newProject, parseTime, formatTime, validateLines, parseLrc, parseSrt, exportCaptions, portableProject, parseProject, splitLine, mergeLines, replaceAll, History } from '../src/editor.js';

test('time parsing and formatting carry into the next minute', () => {
  assert.equal(parseTime('01:23.450'), 83.45);
  assert.equal(parseTime('01:02:03,005'), 3723.005);
  assert.equal(formatTime(59.9996), '01:00.000');
  assert.equal(formatTime(59.996, 2), '01:00.00');
  assert.equal(formatTime(120, 0), '02:00');
  for (const text of ['abc', '-1', '01:60.000', '1:60:00']) assert.throws(() => parseTime(text));
});
test('LRC supports multiple tags, metadata, legacy decimals and negative offsets', () => {
  const lines = parseLrc('[ar:Kiko]\n[offset:-500]\n[00:01.00][00:03:50]春\n[00:03.50]風', 10);
  assert.deepEqual(lines.map(({ start, end, text }) => [start, end, text]), [[0.5, 3, '春'], [3, 10, '春'], [3, 10, '風']]);
  assert.throws(() => parseLrc('[ar:Kiko]'));
});
test('SRT roundtrips multiline Japanese and timestamps over an hour', () => {
  const source = [line(3599.9996, 3602.123, '星の声\n聞こえる')];
  const text = exportCaptions(source, 'srt');
  assert.match(text, /01:00:00,000 --> 01:00:02,123/);
  const result = parseSrt('\uFEFF' + text.replace(/\n/g, '\r\n'));
  assert.equal(result[0].start, 3600); assert.equal(result[0].text, source[0].text);
  assert.throws(() => parseSrt('1\n00:00:05,000 --> 00:00:01,000\n逆転'));
});
test('export sorts a copy, preserves source and uses standard LRC decimals', () => {
  const source = [line(61, 63, '後\n半'), line(1.25, 2, '先')];
  assert.equal(exportCaptions(source, 'lrc'), '[00:01.25]先\n[01:01.00]後 半\n');
  assert.equal(source[0].start, 61);
  assert.equal(exportCaptions(source, 'txt'), '先\n後\n半\n');
});
test('project backups retain review status, pending results and settings, and omit audio', () => {
  const project = newProject(); project.audioBlob = new Blob(['audio']);
  project.lines = [{ ...line(0, 2, '日本語'), reviewed: true }];
  project.settings.searchMode = 'expanded';
  project.pendingResult = { lines: [line(0, 2, '候補')], qualityChecks: [] };
  const portable = portableProject(project);
  assert.equal('audioBlob' in portable, false);
  const restored = parseProject(JSON.stringify(portable));
  assert.notEqual(restored.id, project.id); assert.equal(restored.lines[0].reviewed, true);
  assert.equal(restored.pendingResult.lines[0].text, '候補'); assert.equal(restored.settings.searchMode, 'expanded');
});
test('import validates timing, duplicate identifiers and nonfinite metadata', () => {
  const source = [line(0, 1, 'a'), line(1, 2, 'b')]; source[1].id = source[0].id;
  assert.notEqual(validateLines(source)[0].id, validateLines(source)[1].id);
  assert.throws(() => validateLines([{ start: NaN, end: 1, text: '' }]));
  assert.throws(() => parseProject('{"type":"kiko-project","schemaVersion":2}'));
  const project = portableProject(newProject()); project.audioMeta = { name: 'x', duration: 'Infinity', size: -1 };
  assert.equal(parseProject(JSON.stringify(project)).audioMeta.duration, 0);
});
test('split uses Unicode-safe caret boundaries and clears stale word alignment', () => {
  const original = { ...line(0, 4, '春🌸風'), words: [{ text: '春', startMs: 0, endMs: 500 }] };
  const parts = splitLine(original, 2, 3);
  assert.deepEqual(parts.map((item) => item.text), ['春🌸', '風']);
  assert.equal(parts[0].end, parts[1].start); assert.deepEqual(parts[0].words, []);
  assert.throws(() => splitLine(original, 4));
  assert.equal(mergeLines(line(0, 1, 'hello'), line(1, 2, 'world')).text, 'hello world');
  assert.equal(mergeLines(line(0, 1, '春'), line(1, 2, '風')).text, '春風');
});
test('literal replacement resets review/alignment only for changed captions', () => {
  const lines = [{ ...line(0, 1, 'a.a.'), reviewed: true }, { ...line(1, 2, 'b'), reviewed: true }];
  const result = replaceAll(lines, '.', '$&');
  assert.equal(result.count, 2); assert.equal(result.lines[0].text, 'a$&a$&');
  assert.equal(result.lines[0].reviewed, false); assert.equal(result.lines[1], lines[1]);
});
test('history isolates snapshots and restores recognition audit context', () => {
  const history = new History(); const lines = [line(0, 1, '前')];
  history.checkpoint(lines, lines[0].id, { qualityChecks: ['old'] }); lines[0].text = '後';
  const old = history.undo(lines, null, { qualityChecks: ['new'] });
  assert.equal(old.lines[0].text, '前'); assert.deepEqual(old.context.qualityChecks, ['old']);
  assert.equal(history.redo(old.lines, old.selected, old.context).lines[0].text, '後');
  history.checkpoint(lines, null); assert.equal(history.future.length, 0);
});
