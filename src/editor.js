// Caption and project operations are independent of the browser UI.
export const defaults = { model: 'large-v3', searchMode: 'standard', profile: 'standard', verificationStrategy: 'cross_model', hotwords: '' };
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
    return { id, start: item.start, end: item.end, text: item.text, reviewed: item.reviewed === true,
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
export function exportCaptions(lines, format) {
  const valid = validateLines(lines).sort((a, b) => a.start - b.start);
  if (format === 'lrc') return valid.map((item) => `[${formatTime(item.start, 2)}]${item.text.replace(/\r?\n/g, ' ')}`).join('\n') + '\n';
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
  for (const key of Object.keys(defaults)) if (typeof data.settings?.[key] === 'string') project.settings[key] = data.settings[key].slice(0, 500);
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
