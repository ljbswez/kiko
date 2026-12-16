import { parseGlossary, translationRecipe, translationCurrent, translationDocument, protectedTranslation } from './editor.js';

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
  let previous = '';
  for (const item of lines) {
    const issues = []; const add = (stage, code, message) => issues.push({ stage, code, message });
    if (!item.text.trim()) add('source', 'empty', '原文为空');
    if (item.end <= item.start) add('timing', 'duration', '片段时长为零');
    if (duration && item.end > duration + 0.05) add('timing', 'outside', '结束时间超过音频长度');
    if (overlap.has(item.id)) add('timing', 'overlap', '与相邻字幕重叠，请确认是否为同时说话');
    const compact = item.text.replace(/[\s\p{P}]/gu, '');
    if (item.text.trim() && !item.reviewed) {
      const seconds = item.end - item.start;
      if (seconds > 0 && compact.length >= 6 && compact.length / seconds > 12) add('source', 'dense', '语速或字数异常，请核对断句');
      if (compact.length >= 5 && compact === previous) add('source', 'duplicate', '与上一句相同，可能重复识别');
      const uncertain = item.words?.filter((word) => Number.isFinite(word.confidence) && word.confidence < 0.35 && /[\p{L}\p{N}]/u.test(word.text));
      if (uncertain?.length) {
        const words = uncertain.slice(0, 3).map((word) => word.text.slice(0, 16)).join('、');
        add('source', 'word', '低置信度词「' + words + '」，请回听');
      }
      if (item.recognition?.kind === 'avg_logprob' && item.recognition.sourceText === item.text && item.recognition.confidence < -0.8) add('source', 'confidence', '识别置信度偏低，建议优先回听');
      if (/(.{2,16})\1{3,}/u.test(item.text.replace(/\s/g, ''))) add('source', 'repeat', '疑似重复识别');
      add('source', 'unreviewed', project.audioBlob ? '原文尚未回听确认' : '原文尚未确认');
    }
    previous = compact;
    if (item.text.trim() || item.translation?.text?.trim()) {
      if (!item.translation?.text?.trim()) add('translation', 'missing', '缺少译文');
      else if (!options || !translationCurrent(item, options.source, options.target, options.model, options.recipe, document)) {
        add('translation', 'stale', protectedTranslation(item) ? '人工译文已保护，请核对后重新确认，或单独重译' : '原文、上下文或翻译设置变化，请更新译文');
      }
      else {
        for (const warning of item.translation.warnings || []) add('translation', 'warning', warning);
        if (!item.translation.reviewed) add('translation', 'unreviewed', '译文尚未确认');
      }
    }
    if (issues.length) entries.push({ id: item.id, start: item.start, issues });
  }
  const blockers = entries.filter((entry) => entry.issues.some(isTranslationBlocker));
  const protectedIds = new Set(lines.filter(protectedTranslation).map((item) => item.id));
  // Routine unconfirmed lines and untranslated drafts should not bury real anomalies.
  const priorities = { duration: 6, outside: 6, empty: 6, overlap: 4, confidence: 5, word: 3,
    repeat: 4, duplicate: 3, dense: 2, warning: 2 };
  const difficult = [];
  for (const entry of entries) {
    const signals = entry.issues.filter((issue) => priorities[issue.code] &&
      (issue.stage !== 'translation' || project.settings.exportContent !== 'original'));
    if (!signals.length) continue;
    const codes = new Set(signals.map((issue) => issue.code));
    const score = [...codes].reduce((sum, code) => sum + priorities[code], 0);
    difficult.push({ ...entry, signals, score });
  }
  difficult.sort((a, b) => b.score - a.score || a.start - b.start);
  return { entries, difficult, settingsError, total: lines.length, blockers,
    protectedPending: blockers.filter((entry) => protectedIds.has(entry.id)).length,
    sourcePending: entries.filter((entry) => entry.issues.some((issue) => issue.stage === 'source')).length,
    translationPending: entries.filter((entry) => entry.issues.some((issue) => issue.stage === 'translation')).length,
    timingPending: entries.filter((entry) => entry.issues.some((issue) => issue.stage === 'timing')).length };
}

export function isTranslationBlocker(issue) {
  return issue.code === 'missing' || issue.code === 'stale';
}
