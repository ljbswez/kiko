import { parseProject, portableProject, parseGlossary, validateLines, uid } from './editor.js';

export function recommendModel(models, statuses, hardware, duration) {
  const light = hardware && (hardware.memory_gb < 12 || hardware.threads < 6);
  const long = duration >= 180;
  const choices = light ? ['small', 'medium', 'large-v3-turbo'] :
    long ? ['large-v3-turbo', 'large-v3', 'medium', 'small'] : ['large-v3', 'large-v3-turbo', 'medium', 'small'];
  const available = models.filter((model) => model.available);
  const ready = available.filter((model) => statuses.some((m) => m.id === model.id && m.state === 'ready'));
  const pool = ready.length ? ready : available;
  const model = choices.map((id) => pool.find((m) => m.id === id)).find(Boolean) || pool[0];
  if (!model) return null;
  const reason = (light ? '内存或线程有限，优先轻量模型' : long ? '长录音优先考虑处理速度' : '短片段优先考虑识别质量') +
    (ready.length ? '，优先使用已就绪模型' : '，使用前需下载权重');
  return { model: model.id, label: model.label || model.id, profile: model.profiles[0], reason };
}

export function suggestTerms(lines, glossary) {
  const terms = parseGlossary(glossary);
  const counts = new Map();
  const conflicts = [];
  for (const item of lines) {
    for (const candidate of item.text.match(/[ァ-ヺー]{2,24}|[一-龯々]{2,10}|[A-Za-z][A-Za-z0-9.-]{1,23}/gu) || []) {
      counts.set(candidate, (counts.get(candidate) || 0) + 1);
    }
    if (!item.translation?.text) continue;
    for (const term of terms) {
      if (item.text.includes(term.source) && !item.translation.text.includes(term.target)) {
        conflicts.push({ id: item.id, start: item.start, ...term });
      }
    }
  }
  const known = new Set(terms.map((term) => term.source));
  const suggestions = [...counts].filter(([name, count]) => count >= 2 && !known.has(name))
    .sort((a, b) => b[1] - a[1]).slice(0, 24);
  return { suggestions, conflicts };
}

// The binary container can include large media without base64 or JSON copies.
export function packProject(project) {
  const json = new Blob([JSON.stringify(portableProject(project))]);
  if (json.size > 128 * 1024 ** 2) throw new Error('项目文字信息超过 128 MiB，请使用 JSON 备份。');
  const header = new DataView(new ArrayBuffer(16));
  header.setUint32(0, 0x4b494b4f);
  header.setUint32(4, 1);
  header.setUint32(8, json.size);
  header.setUint32(12, project.audioBlob ? 1 : 0);
  return new Blob([header, json, project.audioBlob || ''], { type: 'application/octet-stream' });
}

export async function unpackProject(file) {
  const header = new DataView(await file.slice(0, 16).arrayBuffer());
  if (header.byteLength !== 16 || header.getUint32(0) !== 0x4b494b4f || header.getUint32(4) !== 1 ||
      header.getUint32(12) > 1 || header.getUint32(8) > 128 * 1024 ** 2) throw new Error('无效的 Kiko 项目文件或版本不兼容。');
  const start = 16 + header.getUint32(8);
  if (start > file.size) throw new Error('项目文件不完整。');
  const project = parseProject(await file.slice(16, start).text());
  if (header.getUint32(12)) {
    if (!project.audioMeta || file.size - start !== project.audioMeta.size) throw new Error('项目媒体长度不匹配。');
    const type = /^(audio|video)\/[\w.+-]+$/.test(project.audioMeta.type) ? project.audioMeta.type : '';
    project.audioBlob = file.slice(start, file.size, type);
  } else if (file.size !== start) throw new Error('项目文件长度异常。');
  return project;
}

export function isVideo(file) {
  return file?.type?.startsWith('video/') || /\.(mp4|webm|m4v|mov|mkv|ogv)$/i.test(file?.name || '');
}

export function transcript(data, model) {
  return { lines: validateLines(data.segments.map((segment) => ({
    id: uid(), start: segment.startMs / 1000, end: segment.endMs / 1000, text: segment.text,
    words: segment.words || [], timestampType: segment.timestamp_type || data.timestamp_type,
    recognition: { sourceText: segment.text, model, confidence: segment.confidence,
      kind: data.engine === 'faster-whisper' ? 'avg_logprob' : 'unknown' },
  }))), qualityChecks: data.quality_checks || [] };
}

export async function transcribeMedia(apiUrl, engine, audio, name, settings, signal, clip = false, request = fetch) {
  const model = engine.models?.find((m) => m.id === settings.model);
  const profile = clip ? (model?.profiles.includes('standard') ? 'standard' : 'longform') : settings.profile;
  const body = new FormData();
  body.append('audio', audio, name);
  body.append('model_size', settings.model);
  body.append('profile', profile);
  body.append('search', model?.search === false ? 'standard' : settings.searchMode);
  body.append('hotwords', model?.hotwords === false ? '' : settings.hotwords);
  if (profile === 'longform_verified') body.append('verification_strategy', settings.verificationStrategy);
  const response = await request(apiUrl + '/transcribe', { method: 'POST', body, signal });
  if (!response.ok) throw new Error((await response.text()).slice(0, 1000));
  const data = await response.json();
  signal.throwIfAborted();
  return data;
}

export async function runQueue(entries, process, signal, progress) {
  for (const entry of entries) {
    if (signal.aborted) break;
    if (entry.status === '完成') continue;
    entry.status = '处理中';
    progress();
    try {
      await process(entry, signal);
      entry.status = '完成';
    } catch (error) {
      entry.status = signal.aborted ? '已停止' : '失败 · ' + error.message;
    }
    progress();
  }
}
