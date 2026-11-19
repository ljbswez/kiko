import { parseGlossary, translationRecipe, translationCurrent, translationDocument } from './editor.js';

export function translationOptions(settings) {
  const model = settings.translationModel || 'sakura-galtransl-7b-v3.7';
  const glossary = model.startsWith('sakura') ? parseGlossary(settings.translationGlossary) : [];
  return { model, glossary, recipe: translationRecipe(model, glossary), source: settings.translationSource || 'ja', target: settings.translationTarget || 'zh' };
}

export function translationBatches(lines, candidates, advanced) {
  const positions = new Map(lines.map((item, index) => [item.id, index]));
  const batches = [];
  for (const item of candidates) {
    let batch = batches.at(-1);
    if (!batch || batch.length >= (advanced ? 8 : 4) || positions.get(item.id) !== positions.get(batch.at(-1).id) + 1 || batch.reduce((sum, row) => sum + row.text.length, 0) + item.text.length > 2000) { batch = []; batches.push(batch); }
    batch.push(item);
  }
  return batches;
}

// These are review hints, never a numerical confidence in semantic correctness.
export function projectAudit(project) {
  const lines = project.lines; const entries = []; let options; let settingsError = '';
  const document = translationDocument(lines);
  try { options = translationOptions(project.settings); } catch (error) { settingsError = error.message; }
  const duration = project.audioMeta?.duration || 0;
  const order = [...lines].sort((a, b) => a.start - b.start || a.end - b.end);
  const overlap = new Set(); let covering;
  for (const item of order) {
    if (covering && item.start < covering.end - 0.01) { overlap.add(item.id); overlap.add(covering.id); }
    if (!covering || item.end > covering.end) covering = item;
  }
  for (const item of lines) {
    const issues = []; const add = (stage, code, message) => issues.push({ stage, code, message });
    if (!item.text.trim()) add('source', 'empty', '原文为空');
    if (item.end <= item.start) add('timing', 'duration', '片段时长为零');
    if (duration && item.end > duration + 0.05) add('timing', 'outside', '结束时间超过音频长度');
    if (overlap.has(item.id)) add('timing', 'overlap', '与相邻字幕重叠，请确认是否为同时说话');
    if (item.text.trim() && !item.reviewed) {
      if (item.recognition?.kind === 'avg_logprob' && item.recognition.sourceText === item.text && item.recognition.confidence < -0.8) add('source', 'confidence', '识别置信度偏低，建议优先回听');
      if (/(.{2,16})\1{3,}/u.test(item.text.replace(/\s/g, ''))) add('source', 'repeat', '疑似重复识别');
      add('source', 'unreviewed', '原文尚未回听确认');
    }
    if (item.text.trim()) {
      if (!item.translation?.text?.trim()) add('translation', 'missing', '尚无中文 / 目标语言译文');
      else if (!options || !translationCurrent(item, options.source, options.target, options.model, options.recipe, document)) add('translation', 'stale', '原文、上下文或翻译设置变化，需要重译或重新复核');
      else {
        for (const warning of item.translation.warnings || []) add('translation', 'warning', warning);
        if (!item.translation.reviewed) add('translation', 'unreviewed', '译文尚未确认');
      }
    }
    if (issues.length) entries.push({ id: item.id, start: item.start, issues });
  }
  return { entries, settingsError, total: lines.length,
    sourcePending: entries.filter((entry) => entry.issues.some((issue) => issue.stage === 'source')).length,
    translationPending: entries.filter((entry) => entry.issues.some((issue) => issue.stage === 'translation')).length,
    timingPending: entries.filter((entry) => entry.issues.some((issue) => issue.stage === 'timing')).length };
}
