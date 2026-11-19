import test from 'node:test';
import assert from 'node:assert/strict';
import { line, newProject, portableProject, parseProject, exportCaptions, translationCurrent, applyTranslations, splitLine, replaceAll, parseGlossary, translationRecipe, translationContext } from '../src/editor.js';

const translatedLine = () => ({ ...line(1.25, 2.5, '今日は晴れです。'), translation: {
  text: '今天是晴天。', sourceText: '今日は晴れです。', source: 'ja', target: 'zh', model: 'm2m100-418m-int8',
} });

test('translation survives JSON backups and original exports retain original text', () => {
  const project = newProject(); project.lines = [translatedLine()];
  const restored = parseProject(JSON.stringify(portableProject(project)));
  assert.deepEqual(restored.lines[0].translation, project.lines[0].translation);
  assert.equal(exportCaptions(restored.lines, 'txt'), '今日は晴れです。\n');
  assert.equal(translationCurrent(restored.lines[0], 'ja', 'zh'), true);
});

test('bilingual SRT and LRC share original timings and translated-only export omits originals', () => {
  const lines = [translatedLine()]; const options = { mode: 'bilingual', source: 'ja', target: 'zh' };
  assert.match(exportCaptions(lines, 'srt', options), /00:00:01,250 --> 00:00:02,500\n今日は晴れです。\n今天是晴天。/);
  assert.equal(exportCaptions(lines, 'lrc', options), '[00:01.25]今日は晴れです。\n[00:01.25]今天是晴天。\n');
  assert.equal(exportCaptions(lines, 'txt', { ...options, mode: 'translated' }), '今天是晴天。\n');
  assert.equal(lines[0].text, '今日は晴れです。');
});

test('source edits, language changes and splits prevent stale translations from being exported', () => {
  const item = translatedLine(); item.text = '明日は雨です。';
  assert.equal(translationCurrent(item), false);
  assert.throws(() => exportCaptions([item], 'srt', { mode: 'bilingual' }), /原文已修改/);
  assert.throws(() => exportCaptions([{ ...item, text: '' }], 'srt', { mode: 'bilingual' }), /原文已修改/);
  assert.throws(() => exportCaptions([translatedLine()], 'txt', { mode: 'translated', target: 'en' }), /语言.*不匹配/);
  const split = splitLine(translatedLine(), 2, 3);
  assert.equal(split.some((part) => part.translation), false);
  const replaced = replaceAll([translatedLine()], '今日', '明日').lines[0];
  assert.equal(translationCurrent(replaced), false);
});

test('late translations skip modified original text, edited translations and deleted rows', () => {
  const originals = [translatedLine(), translatedLine(), translatedLine(), translatedLine()];
  const current = structuredClone(originals.slice(0, 3)); current[0].text = '修正'; current[1].translation.text = '手工译文';
  const results = originals.map((item) => ({ id: item.id, text: item.text, translation: '新译文' }));
  const result = applyTranslations(current, originals, results, 'ja', 'zh', 'test');
  assert.equal(result.applied, 1); assert.equal(result.lines[0].text, '修正');
  assert.equal(result.lines[1].translation.text, '手工译文'); assert.equal(result.lines[2].translation.text, '新译文');
  assert.equal(result.lines[2].start, 1.25); assert.equal(result.lines.length, 3);
});

test('glossaries reject duplicate or malformed terms and settings invalidate old recipes', () => {
  const terms = parseGlossary('美咲=美咲 #女角色\n先輩->前辈\n#备注');
  assert.deepEqual(terms, [{ source: '美咲', target: '美咲', note: '女角色' }, { source: '先輩', target: '前辈', note: '' }]);
  assert.throws(() => parseGlossary('美咲=美咲\n美咲=美子'), /重复/);
  assert.throws(() => parseGlossary('没有分隔符'), /格式/);
  const recipe = translationRecipe('sakura', terms);
  assert.notEqual(recipe, translationRecipe('sakura', []));
  const item = translatedLine(); item.translation.recipe = recipe;
  assert.equal(translationCurrent(item, 'ja', 'zh', 'sakura'), false);
  assert.equal(translationCurrent(item, 'ja', 'zh', item.translation.model, 'different'), false);
});

test('neighbors and prior translated context are bounded and preserve document order', () => {
  const lines = Array.from({ length: 9 }, (_, index) => line(index, index + 1, `原文${index}`));
  const context = translationContext(lines, lines.slice(4, 6), [{ id: lines[3].id, translation: '上句译文' }], 'ja', 'zh');
  assert.deepEqual(context.before.map((item) => item.text), ['原文1', '原文2', '原文3']);
  assert.equal(context.before[2].translation, '上句译文');
  assert.deepEqual(context.after.map((item) => item.text), ['原文6', '原文7', '原文8']);
});

test('warnings and glossary settings survive a backup without changing audio or timestamps', () => {
  const project = newProject(); project.lines = [translatedLine()];
  project.lines[0].translation.warnings = ['数字可能变化']; project.lines[0].translation.recipe = 'v1-test';
  project.settings.translationGlossary = Array.from({ length: 50 }, (_, i) => `名前${i}=姓名${i}`).join('\n');
  const result = parseProject(JSON.stringify(portableProject(project)));
  assert.equal(result.settings.translationGlossary, project.settings.translationGlossary);
  assert.deepEqual(result.lines[0].translation.warnings, ['数字可能变化']);
  assert.equal(result.lines[0].translation.recipe, 'v1-test'); assert.equal(result.lines[0].start, 1.25);
});

test('manually checked translations survive model changes while stale originals still block export', () => {
  const item = translatedLine(); item.translation.edited = true;
  assert.equal(translationCurrent(item, 'ja', 'zh', 'sakura', 'new-recipe'), true);
  assert.equal(exportCaptions([item], 'txt', { mode: 'translated', model: 'sakura', recipe: 'new-recipe' }), '今天是晴天。\n');
  item.text = '原文修改';
  assert.equal(translationCurrent(item, 'ja', 'zh', 'sakura', 'new-recipe'), false);
});
