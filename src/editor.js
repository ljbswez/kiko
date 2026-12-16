import { styledCaptions, readCues } from './formats.js';

// Caption and project operations are independent of the browser UI.
export const defaults = { model: 'large-v3', searchMode: 'standard', profile: 'standard', verificationStrategy: 'cross_model', hotwords: '', translationSource: 'ja', translationTarget: 'zh', translationModel: 'sakura-galtransl-7b-v3.7', translationGlossary: '', exportContent: 'bilingual', exportFormat: 'srt', captionColor: '#ffffff', captionSize: '48', captionPosition: 'bottom', captionOutline: 'on' };
export function normalizeOutput(settings) {
  // Pre-0.3 projects used original LRC. Never change their output on migration.
  if (!['original', 'translated', 'bilingual'].includes(settings.exportContent)) settings.exportContent = 'original';
  if (!['srt', 'lrc', 'txt', 'ass', 'vtt'].includes(settings.exportFormat)) settings.exportFormat = 'lrc';
}
export const uid = () => crypto.randomUUID();
export function newProject() {
  const now = Date.now();
  return { type: 'kiko-project', schemaVersion: 1, id: uid(), name: '未命名项目', createdAt: now, updatedAt: now,
    audioMeta: null, audioBlob: null, lines: [], settings: { ...defaults }, qualityChecks: [] };
}
export function line(start = 0, end = start + 3, text = '') {
  return { id: uid(), start, end, text, words: [], timestampType: 'manual' };
}
export function parseTime(value) {
  const text = String(value).trim().replace(',', '.');
  if (/^\d+(?:\.\d{1,3})?$/.test(text)) return Number(text);
  const match = text.match(/^(?:(\d+):)?(\d+):(\d{1,2})(?:\.(\d{1,3}))?$/);
  if (!match || Number(match[3]) >= 60 || (match[1] !== undefined && Number(match[2]) >= 60)) throw new Error('时间格式应为 分:秒.毫秒，例如 01:23.450');
  return Number(match[1] || 0) * 3600 + Number(match[2]) * 60 + Number(match[3]) + Number(`0.${match[4] || 0}`);
}
export function formatTime(seconds, digits = 3) {
  const unit = 10 ** digits;
  const ticks = Math.round(Math.max(0, Number(seconds) || 0) * unit);
  return `${String(Math.floor(ticks / unit / 60)).padStart(2, '0')}:${String(Math.floor(ticks / unit) % 60).padStart(2, '0')}${digits ? `.${String(ticks % unit).padStart(digits, '0')}` : ''}`;
}
export function validateLines(lines) {
  if (!Array.isArray(lines) || lines.length > 20000) throw new Error('项目片段数量无效（最多 20,000 条）。');
  const ids = new Set();
  return lines.map((item, index) => {
    if (!item || !Number.isFinite(item.start) || !Number.isFinite(item.end) || item.start < 0 || item.end < item.start || typeof item.text !== 'string') throw new Error(`第 ${index + 1} 条片段的文字或时间无效。`);
    const id = typeof item.id === 'string' && !ids.has(item.id) ? item.id : uid();
    ids.add(id);
    const translated = item.translation;
    const translation = translated && typeof translated.text === 'string' && typeof translated.sourceText === 'string' &&
      ['ja', 'zh', 'en', 'ko'].includes(translated.source) && ['ja', 'zh', 'en', 'ko'].includes(translated.target) ?
      { text: translated.text, sourceText: translated.sourceText, source: translated.source, target: translated.target, model: String(translated.model || ''),
        ...(translated.edited === true ? { edited: true } : {}),
        ...(translated.reviewed === true ? { reviewed: true } : {}),
        ...(translated.context !== undefined ? { context: validProvenance(translated.context) ? structuredClone(translated.context) : { version: 0 } } : {}),
        ...(Array.isArray(translated.warnings) ? { warnings: translated.warnings.filter((warning) => typeof warning === 'string').slice(0, 100) } : {}),
        ...(typeof translated.recipe === 'string' ? { recipe: translated.recipe.slice(0, 100) } : {}) } : null;
    const recognition = item.recognition && typeof item.recognition.sourceText === 'string' ? {
      sourceText: item.recognition.sourceText, model: String(item.recognition.model || ''),
      ...(Number.isFinite(item.recognition.confidence) ? { confidence: item.recognition.confidence } : {}),
      kind: item.recognition.kind === 'avg_logprob' ? 'avg_logprob' : 'unknown',
    } : null;
    return { id, start: item.start, end: item.end, text: item.text, reviewed: item.reviewed === true, ...(translation ? { translation } : {}), ...(recognition ? { recognition } : {}),
      words: Array.isArray(item.words) ? item.words.filter((word) => word && typeof word.text === 'string' && Number.isFinite(word.startMs) && Number.isFinite(word.endMs) && word.startMs >= 0 && word.endMs >= word.startMs) : [],
      timestampType: ['word', 'segment', 'speech_window', 'manual', 'mixed'].includes(item.timestampType) ? item.timestampType : 'manual' };
  });
}
export function parseLrc(text, duration = 0) {
  const offset = Number(text.match(/\[offset:([+-]?\d+)\]/i)?.[1] || 0) / 1000;
  const parsed = [];
  for (const row of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const tags = [...row.matchAll(/\[(\d+:\d{1,2}(?:[.:]\d{1,3})?)\]/g)];
    const caption = row.replace(/\[\d+:\d{1,2}(?:[.:]\d{1,3})?\]/g, '').trim();
    for (const tag of tags) {
      const timestamp = tag[1].replace(/:(\d{1,3})$/, (whole, fraction) => tag[1].split(':').length > 2 ? `.${fraction}` : whole);
      parsed.push(line(Math.max(0, parseTime(timestamp) + offset), 0, caption));
    }
  }
  if (!parsed.length) throw new Error('没有找到 LRC 时间标签，例如 [00:12.50]。');
  parsed.sort((a, b) => a.start - b.start);
  let nextStart;
  for (let index = parsed.length - 1; index >= 0; index--) {
    const item = parsed[index];
    if (parsed[index + 1]?.start > item.start) nextStart = parsed[index + 1].start;
    item.end = nextStart ?? (duration > item.start ? duration : item.start + 3);
  }
  return validateLines(parsed);
}
export function parseSrt(text) {
  const blocks = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim().split(/\n[ \t]*\n/);
  const parsed = [];
  for (const block of blocks) {
    if (!block.trim()) continue;
    const parts = block.split('\n');
    const at = /^\d+$/.test(parts[0].trim()) ? 1 : 0;
    const match = parts[at]?.match(/^(\d+:\d{2}:\d{2}[,.]\d{1,3})\s*-->\s*(\d+:\d{2}:\d{2}[,.]\d{1,3})(?:\s.*)?$/);
    if (!match) throw new Error(`第 ${parsed.length + 1} 条 SRT 的时间格式无效。`);
    parsed.push(line(parseTime(match[1]), parseTime(match[2]), parts.slice(at + 1).join('\n')));
  }
  if (!parsed.length) throw new Error('SRT 文件中没有字幕。');
  return validateLines(parsed).sort((a, b) => a.start - b.start);
}
export function protectedTranslation(item) {
  const t = item.translation;
  return !!t?.text?.trim() && (t.edited === true || t.reviewed === true || t.model === 'manual');
}
export function translationCurrent(item, source, target, model, recipe, documentLines) {
  return !!item.translation?.text?.trim() && item.translation.sourceText === item.text &&
    (!source || item.translation.source === source) && (!target || item.translation.target === target) &&
    (item.translation.edited === true || ((!model || item.translation.model === model) && (!recipe || item.translation.recipe === recipe))) &&
    (!documentLines || translationContextCurrent(item.translation.context, documentLines));
}
function validProvenance(value) {
  return value?.version === 1 && Array.isArray(value.batchIds) && value.batchIds.length > 0 && value.batchIds.length <= 16 &&
    value.batchIds.every((id) => typeof id === 'string') && typeof value.sourceHash === 'string' &&
    Array.isArray(value.history) && value.history.length <= 3 && value.history.every((item) => item && typeof item.id === 'string' && typeof item.hash === 'string');
}
function fingerprint(value) {
  const text = JSON.stringify(value); let first = 2166136261; let second = 5381;
  for (const char of text) { const code = char.codePointAt(0); first = Math.imul(first ^ code, 16777619); second = Math.imul(second, 33) ^ code; }
  return `${text.length}-${(first >>> 0).toString(16)}-${(second >>> 0).toString(16)}`;
}
// A short-lived index, rebuilt for each audit/render so mutable edits never use a stale cache.
export function translationDocument(lines) {
  return { lines, positions: new Map(lines.map((item, index) => [item.id, index])), checks: new Map() };
}
function contextWindow(document, ids) {
  const lines = document.lines || document;
  const first = document.positions ? (document.positions.get(ids[0]) ?? -1) : lines.findIndex((item) => item.id === ids[0]);
  if (first < 0 || ids.some((id, index) => lines[first + index]?.id !== id)) return null;
  return { before: lines.slice(Math.max(0, first - 3), first), batch: lines.slice(first, first + ids.length), after: lines.slice(first + ids.length, first + ids.length + 3) };
}
function sourceHash(window) {
  return fingerprint({ before: window.before.map((item) => [item.id, item.text.slice(0, 1000)]), batch: window.batch.map((item) => [item.id, item.text]), after: window.after.map((item) => [item.id, item.text.slice(0, 1000)]) });
}
export function translationProvenance(lines, batch, context) {
  const batchIds = batch.map((item) => item.id); const window = contextWindow(lines, batchIds);
  if (!window) throw new Error('片段顺序已改变，请重新翻译。');
  return { version: 1, batchIds, sourceHash: sourceHash(window), history: window.before.flatMap((item, index) => context.before?.[index]?.translation ? [{ id: item.id, hash: fingerprint(context.before[index].translation) }] : []) };
}
export function translationContextCurrent(provenance, lines) {
  if (!provenance) return true; // Old backups predate context provenance.
  if (!validProvenance(provenance)) return false;
  const key = lines.checks ? JSON.stringify(provenance) : null;
  if (key && lines.checks.has(key)) return lines.checks.get(key);
  const window = contextWindow(lines, provenance.batchIds);
  if (!window || sourceHash(window) !== provenance.sourceHash) return false;
  const current = provenance.history.every((entry) => {
    const item = window.before.find((row) => row.id === entry.id);
    return item && translationCurrent(item) && fingerprint(item.translation.text.slice(0, 1000)) === entry.hash;
  });
  if (key) lines.checks.set(key, current);
  return current;
}
export function parseGlossary(text) {
  const terms = []; const seen = new Set();
  for (const raw of String(text || '').split(/\r?\n/)) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const match = raw.match(/^(.+?)(?:->|→|=)([^#]+?)(?:\s*#(.*))?$/);
    if (!match) throw new Error('术语格式应为 日文=中文，可用 # 添加备注。');
    const term = { source: match[1].trim(), target: match[2].trim(), note: (match[3] || '').trim() };
    if (!term.source || !term.target || term.source.length > 100 || term.target.length > 100 || term.note.length > 200) throw new Error('术语原词 / 译法限100字，备注限200字，不能为空。');
    if (seen.has(term.source)) throw new Error(`术语重复：${term.source}`);
    seen.add(term.source); terms.push(term);
  }
  if (terms.length > 100 || terms.reduce((total, term) => total + term.source.length + term.target.length + term.note.length, 0) > 8000) throw new Error('术语表最多100条、共8,000字符。');
  return terms;
}
export function translationRecipe(model, glossary) {
  // Stable setting identity, used only to mark old translations for review, not for security.
  let hash = 2166136261;
  for (const char of JSON.stringify({ version: 1, model, glossary })) { hash ^= char.codePointAt(0); hash = Math.imul(hash, 16777619); }
  return `v1-${(hash >>> 0).toString(16)}`;
}
export function translationContext(lines, batch, completed, source, target, model, recipe) {
  const index = new Map(lines.map((item, position) => [item.id, position]));
  const known = new Map(completed.map((item) => [item.id, item.translation]));
  const positions = batch.map((item) => index.get(item.id));
  const context = (item) => ({ text: item.text.slice(0, 1000), translation: (known.get(item.id) || (translationCurrent(item, source, target, model, recipe, lines) ? item.translation.text : '')).slice(0, 1000) });
  return { before: lines.slice(Math.max(0, Math.min(...positions) - 3), Math.min(...positions)).map(context),
    after: lines.slice(Math.max(...positions) + 1, Math.max(...positions) + 4).map((item) => ({ text: item.text.slice(0, 1000) })) };
}
export function applyTranslations(lines, originals, results, source, target, model, recipe) {
  const snapshots = new Map(originals.map((item) => [item.id, item]));
  const translations = new Map(results.map((item) => [item.id, item]));
  let applied = 0;
  const updated = lines.map((item) => {
    const old = snapshots.get(item.id); const result = translations.get(item.id);
    if (!old || !result || result.text !== old.text || item.text !== old.text ||
      JSON.stringify(item.translation) !== JSON.stringify(old.translation)) return item;
    applied++;
    return { ...item, translation: { text: result.translation, sourceText: item.text, source, target, model,
      ...(recipe ? { recipe } : {}), ...(result.context ? { context: structuredClone(result.context) } : {}), ...(result.warnings?.length ? { warnings: result.warnings } : {}) } };
  });
  return { lines: updated, applied };
}
export function importCaptions(text, format, duration = 0) {
  if (format === 'lrc') return parseLrc(text, duration);
  if (format === 'srt') return parseSrt(text);
  if (!['ass', 'vtt'].includes(format)) throw new Error('不支持的字幕格式。');
  return validateLines(readCues(text, format).map((cue) => line(cue.start, cue.end, cue.text))).sort((a, b) => a.start - b.start);
}
export function exportCaptions(lines, format, { mode = 'original', source, target, model, recipe, style } = {}) {
  const valid = validateLines(lines).sort((a, b) => a.start - b.start);
  const document = translationDocument(lines);
  if (!['original', 'translated', 'bilingual'].includes(mode)) throw new Error('不支持的导出内容。');
  if (mode !== 'original') {
    if (valid.some((item) => (item.text.trim() || item.translation?.text.trim()) && !translationCurrent(item, source, target, model, recipe, document))) throw new Error('部分句子尚未翻译、原文已修改、上下文已变化或译文语言 / 模型 / 术语设置不匹配，请更新翻译或复核后导出。');
    for (const item of valid) item.text = mode === 'translated' ? (item.translation?.text || '') : [item.text, item.translation?.text].filter(Boolean).join('\n');
  }
  if (format === 'ass' || format === 'vtt') return styledCaptions(valid, format, style);
  if (format === 'lrc') return valid.map((item) => mode === 'bilingual' ? item.text.split(/\r?\n/).map((text) => `[${formatTime(item.start, 2)}]${text}`).join('\n') : `[${formatTime(item.start, 2)}]${item.text.replace(/\r?\n/g, ' ')}`).join('\n') + '\n';
  if (format === 'txt') return valid.map((item) => item.text).join('\n') + '\n';
  if (format !== 'srt') throw new Error('不支持的导出格式。');
  const stamp = (time) => {
    const milliseconds = Math.round(time * 1000);
    return `${String(Math.floor(milliseconds / 3600000)).padStart(2, '0')}:${String(Math.floor(milliseconds / 60000) % 60).padStart(2, '0')}:${String(Math.floor(milliseconds / 1000) % 60).padStart(2, '0')},${String(milliseconds % 1000).padStart(3, '0')}`;
  };
  return valid.map((item, index) => `${index + 1}\n${stamp(item.start)} --> ${stamp(item.end)}\n${item.text.replace(/\r\n?/g, '\n').replace(/\n[ \t]*\n/g, '\n')}`).join('\n\n') + '\n';
}
export function portableProject(project) {
  return { type: 'kiko-project', schemaVersion: 1, name: project.name, createdAt: project.createdAt,
    audioMeta: project.audioMeta, lines: validateLines(project.lines), settings: { ...project.settings }, qualityChecks: project.qualityChecks || [], pendingResult: project.pendingResult || null };
}
export function parseProject(text) {
  const data = JSON.parse(text);
  if (data?.type !== 'kiko-project' || data.schemaVersion !== 1) throw new Error('不是受支持的 Kiko 项目备份。');
  const project = newProject();
  project.name = typeof data.name === 'string' ? data.name.slice(0, 200) : '导入的项目';
  project.lines = validateLines(data.lines);
  const finite = (value) => Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0;
  if (data.audioMeta && typeof data.audioMeta.name === 'string') project.audioMeta = {
    name: data.audioMeta.name, type: String(data.audioMeta.type || ''), size: finite(data.audioMeta.size),
    duration: finite(data.audioMeta.duration), lastModified: finite(data.audioMeta.lastModified),
  };
  for (const key of Object.keys(defaults)) if (typeof data.settings?.[key] === 'string') project.settings[key] = data.settings[key].slice(0, key === 'translationGlossary' ? 12000 : 500);
  for (const key of ['exportContent', 'exportFormat']) project.settings[key] = data.settings?.[key];
  normalizeOutput(project.settings);
  const checks = (items) => Array.isArray(items) ? items.filter((check) => check && Number.isFinite(check.startMs) && Number.isFinite(check.endMs) && check.startMs >= 0 && check.endMs >= check.startMs) : [];
  project.qualityChecks = checks(data.qualityChecks);
  if (data.pendingResult?.lines) project.pendingResult = { lines: validateLines(data.pendingResult.lines), qualityChecks: checks(data.pendingResult.qualityChecks) };
  return project;
}
export function splitLine(item, position, caret) {
  if (!(position > item.start && position < item.end)) throw new Error('先把播放位置移到当前片段内部，再拆分。');
  const chars = [...item.text];
  let at = Number.isInteger(caret) ? [...item.text.slice(0, caret)].length : Math.floor(chars.length / 2);
  if (at <= 0 || at >= chars.length) at = Math.floor(chars.length / 2);
  return [line(item.start, position, chars.slice(0, at).join('')), line(position, item.end, chars.slice(at).join(''))];
}
export function mergeLines(first, second) {
  const separator = /[\p{Script=Latin}\d]$/u.test(first.text) && /^[\p{Script=Latin}\d]/u.test(second.text) ? ' ' : '';
  return line(Math.min(first.start, second.start), Math.max(first.end, second.end), first.text + separator + second.text);
}
export function replaceAll(lines, query, replacement) {
  if (!query) return { lines, count: 0 };
  let count = 0;
  const changed = lines.map((item) => {
    const parts = item.text.split(query);
    count += parts.length - 1;
    return parts.length > 1 ? { ...item, text: parts.join(replacement), words: [], timestampType: 'manual', reviewed: false } : item;
  });
  return { lines: changed, count };
}
export class History {
  past = [];
  future = [];
  checkpoint(lines, selected, context = {}) {
    const snapshot = structuredClone({ lines, selected, context });
    if (JSON.stringify(this.past.at(-1)) !== JSON.stringify(snapshot)) this.past.push(snapshot);
    if (this.past.length > 60) this.past.shift();
    this.future = [];
  }
  undo(lines, selected, context = {}) {
    if (!this.past.length) return null;
    this.future.push(structuredClone({ lines, selected, context }));
    return this.past.pop();
  }
  redo(lines, selected, context = {}) {
    if (!this.future.length) return null;
    this.past.push(structuredClone({ lines, selected, context }));
    return this.future.pop();
  }
}
