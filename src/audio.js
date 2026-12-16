// Decode once per attachment. Keep mono PCM for precise excerpts and small peak
// buckets for painting, independent of the original container and bitrate.
const rate = 16000;
const bucket = 160;

export function analyzeBuffer(buffer) {
  const channels = Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i));
  const pcm = new Int16Array(buffer.length);
  const peaks = new Float32Array(Math.ceil(buffer.length / bucket));
  let max = 0;
  for (let i = 0; i < buffer.length; i++) {
    let sum = 0;
    for (const channel of channels) sum += channel[i];
    const sample = Math.min(1, Math.max(-1, sum / channels.length));
    pcm[i] = Math.round(sample * (sample < 0 ? 32768 : 32767));
    const bin = Math.floor(i / bucket);
    peaks[bin] = Math.max(peaks[bin], Math.abs(sample));
    max = Math.max(max, peaks[bin]);
  }
  if (max) for (let i = 0; i < peaks.length; i++) peaks[i] /= max;
  return { pcm, peaks, duration: pcm.length / rate, binsPerSecond: rate / bucket };
}

export async function decodeTrack(file, isCurrent) {
  const bytes = await file.arrayBuffer();
  if (!isCurrent()) return null;
  const buffer = await new OfflineAudioContext(1, 1, rate).decodeAudioData(bytes);
  return isCurrent() ? analyzeBuffer(buffer) : null;
}

export function clipWav(track, start, end) {
  const first = Math.max(0, Math.round(start * rate));
  const last = Math.min(track.pcm.length, Math.round(end * rate));
  if (!(last > first)) throw new Error('请先将本句的起止时间调整到音频范围内。');
  const size = (last - first) * 2;
  const data = new DataView(new ArrayBuffer(44 + size));
  const tag = (offset, value) => [...value].forEach((char, i) => data.setUint8(offset + i, char.charCodeAt(0)));
  tag(0, 'RIFF'); data.setUint32(4, 36 + size, true); tag(8, 'WAVE'); tag(12, 'fmt ');
  data.setUint32(16, 16, true); data.setUint16(20, 1, true); data.setUint16(22, 1, true);
  data.setUint32(24, rate, true); data.setUint32(28, rate * 2, true);
  data.setUint16(32, 2, true); data.setUint16(34, 16, true);
  tag(36, 'data'); data.setUint32(40, size, true);
  for (let i = first; i < last; i++) data.setInt16(44 + (i - first) * 2, track.pcm[i], true);
  return new Blob([data], { type: 'audio/wav' });
}

// Preserve the user's line boundaries even when the engine splits a sentence.
export function clipCandidate(data, target, model) {
  const segments = data.segments.filter((segment) => segment.text.trim());
  if (!segments.length) return null;
  const text = segments.map((segment) => segment.text.trim()).join('');
  const offset = Math.round(target.start * 1000);
  const absolute = (ms) => Math.max(offset, Math.min(Math.round(target.end * 1000), offset + ms));
  const words = segments.flatMap((segment) => (segment.words || [])
    .filter((word) => typeof word.text === 'string' && Number.isFinite(word.startMs) && Number.isFinite(word.endMs) && word.endMs >= word.startMs)
    .map((word) => ({ ...word, startMs: absolute(word.startMs), endMs: absolute(word.endMs) })));
  const scores = segments.map((segment) => segment.confidence).filter(Number.isFinite);
  const recognition = { sourceText: text, model, kind: data.engine === 'faster-whisper' ? 'avg_logprob' : 'unknown' };
  if (scores.length) recognition.confidence = Math.min(...scores);
  return { text, words, recognition, reviewed: false, timestampType: words.length ? 'word' : 'manual' };
}

export function sameTarget(item, target) {
  return !!item && item.id === target.id && item.text === target.text && item.start === target.start && item.end === target.end;
}
