import test from 'node:test';
import assert from 'node:assert/strict';
import { line, newProject, translationContext, translationProvenance, translationCurrent, applyTranslations, portableProject, parseProject, exportCaptions, translationDocument } from '../src/editor.js';
import { projectAudit, translationOptions, translationBatches } from '../src/workflow.js';

function projectWithTranslation() {
  const project = newProject(); project.lines = [line(0, 1, '美咲です。'), line(1, 2, '鍵を忘れた。'), line(2, 3, '明日行きます。')];
  const batch = project.lines.slice(1, 2); const options = translationOptions(project.settings);
  const context = translationContext(project.lines, batch, [], options.source, options.target, options.model, options.recipe);
  const provenance = translationProvenance(project.lines, batch, context);
  project.lines = applyTranslations(project.lines, batch, [{ ...batch[0], translation: '忘了钥匙。', context: provenance }], options.source, options.target, options.model, options.recipe).lines;
  return project;
}

test('persisted context detects neighbor edits, insertion and deletion after JSON restore', () => {
  for (const edit of [
    (lines) => { lines[0].text = '太郎です。'; },
    (lines) => { lines.splice(1, 0, line(0.5, 1, '新しい文。')); },
    (lines) => { lines.splice(2, 1); },
  ]) {
    const project = parseProject(JSON.stringify(portableProject(projectWithTranslation())));
    const item = project.lines[1]; assert.equal(translationCurrent(item, undefined, undefined, undefined, undefined, project.lines), true);
    edit(project.lines);
    assert.equal(translationCurrent(item, undefined, undefined, undefined, undefined, project.lines), false);
    assert.ok(projectAudit(project).entries.find((entry) => entry.id === item.id).issues.some((issue) => issue.code === 'stale'));
    assert.throws(() => exportCaptions(project.lines, 'srt', { mode: 'bilingual' }), /上下文/);
  }
});

test('used translated history is tracked and edited history invalidates downstream translations', () => {
  const project = projectWithTranslation(); const prior = project.lines[0];
  prior.translation = { source: 'ja', target: 'zh', sourceText: prior.text, model: 'manual', text: '我是美咲。', edited: true };
  const item = project.lines[1];
  const context = translationContext(project.lines, [item], [], 'ja', 'zh');
  item.translation.context = translationProvenance(project.lines, [item], context);
  assert.equal(translationCurrent(item, undefined, undefined, undefined, undefined, project.lines), true);
  prior.translation.text = '她是美咲。';
  assert.equal(translationCurrent(item, undefined, undefined, undefined, undefined, project.lines), false);
  assert.equal(translationContext(project.lines, [project.lines[2]], [], 'ja', 'zh').before[1].translation, '');
});

test('invalid context in imported backups cannot silently become a current translation', () => {
  const project = projectWithTranslation(); project.lines[1].translation.context = { version: 1, history: [null] };
  const restored = parseProject(JSON.stringify(portableProject(project)));
  assert.equal(translationCurrent(restored.lines[1], undefined, undefined, undefined, undefined, restored.lines), false);
});

test('recognition evidence and independent human review flags survive backups', () => {
  const project = projectWithTranslation(); const item = project.lines[1];
  item.reviewed = true; item.recognition = { sourceText: item.text, model: 'small', confidence: -1.2, kind: 'avg_logprob' };
  item.translation.reviewed = true;
  const restored = parseProject(JSON.stringify(portableProject(project)));
  assert.deepEqual(restored.lines[1], item);
});

test('audit separates source, translation and timing hints without claiming semantic accuracy', () => {
  const project = projectWithTranslation(); project.audioMeta = { duration: 2.5 };
  project.lines[0].recognition = { sourceText: project.lines[0].text, confidence: -1.2, kind: 'avg_logprob' };
  project.lines[1].start = 0.8;
  const audit = projectAudit(project);
  assert.equal(audit.sourcePending, 3); assert.equal(audit.translationPending, 3); assert.equal(audit.timingPending, 3);
  assert.ok(audit.entries[0].issues.some((issue) => issue.code === 'confidence'));
  project.lines[0].reviewed = true;
  assert.equal(projectAudit(project).entries[0].issues.some((issue) => issue.stage === 'source'), false);
});

test('large document context checks share a bounded render-local index', () => {
  const project = newProject(); project.lines = Array.from({ length: 20000 }, (_, i) => line(i, i + 1, `日本語${i}`));
  const batches = translationBatches(project.lines, project.lines, true);
  const sourceDocument = translationDocument(project.lines);
  for (const batch of batches) {
    const provenance = translationProvenance(sourceDocument, batch, {});
    for (const item of batch) item.translation = { text: '译文', sourceText: item.text, source: 'ja', target: 'zh', model: 'manual', edited: true, context: provenance };
  }
  assert.equal(projectAudit(project).translationPending, 20000);
  const index = translationDocument(project.lines);
  assert.ok(project.lines.every((item) => translationCurrent(item, 'ja', 'zh', undefined, undefined, index)));
  assert.equal(index.checks.size, batches.length);
  project.lines[9999].text = '修正';
  assert.equal(translationCurrent(project.lines[9998], 'ja', 'zh', undefined, undefined, translationDocument(project.lines)), false);
});
