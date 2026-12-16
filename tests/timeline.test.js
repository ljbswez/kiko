import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeBuffer, clipWav, clipCandidate } from '../src/audio.js';
import { boundaryTime, timeWindow } from '../src/timeline.js';
import { line, newProject } from '../src/editor.js';
import { projectAudit } from '../src/workflow.js';

test('wave peaks represent 10 ms of mixed PCM including silence and the final partial bucket', () => {
  const samples = new Float32Array(321);
  samples[160] = 1; samples[320] = -0.5;
  const track = analyzeBuffer({ length: samples.length, numberOfChannels: 2,
    getChannelData: (index) => index ? new Float32Array(321) : samples });
  assert.deepEqual([...track.peaks], [0, 1, 0.5]);
  assert.equal(track.pcm[160], 16384);
  assert.equal(track.pcm[320], -8192);
  assert.equal(track.duration, 321 / 16000);
});

test('excerpt WAV contains exactly the requested samples, clipped at EOF', async () => {
  const pcm = new Int16Array(16000);
  pcm[4000] = -2048; pcm[7999] = 1024;
  const clip = clipWav({ pcm }, 0.25, 0.5);
  const view = new DataView(await clip.arrayBuffer());
  assert.equal(clip.type, 'audio/wav');
  assert.equal(clip.size, 8044);
  assert.equal(view.getUint32(24, true), 16000);
  assert.equal(view.getUint32(40, true), 8000);
  assert.equal(view.getInt16(44, true), -2048);
  assert.equal(view.getInt16(8042, true), 1024);
  assert.equal(clipWav({ pcm }, 0.99, 2).size, 364);
  assert.throws(() => clipWav({ pcm }, 0.6, 0.6), /时间/);
  assert.throws(() => clipWav({ pcm }, 2, 3), /时间/);
});

test('local results merge into one line and clamp word milliseconds to the source interval', () => {
  const target = line(12.345, 14, '元');
  const data = { engine: 'faster-whisper', segments: [
    { text: ' 雨 ', confidence: -0.5, words: [{ text: '雨', startMs: -10, endMs: 220 }] },
    { text: 'です。', confidence: -1, words: [{ text: 'です', startMs: 230, endMs: 2000 }] },
  ] };
  const result = clipCandidate(data, target, 'small');
  assert.equal(result.text, '雨です。');
  assert.equal(result.recognition.confidence, -1);
  assert.deepEqual(result.words.map((word) => [word.startMs, word.endMs]), [[12345, 12565], [12575, 14000]]);
  assert.equal(clipCandidate({ segments: [{ text: ' ' }] }, target, 'small'), null);
});

test('timeline zoom stays inside the recording, drag never crosses the opposite edge', () => {
  assert.deepEqual(timeWindow(3600, 20, 3599), { start: 3580, end: 3600, width: 20 });
  assert.deepEqual(timeWindow(2, 20, 0), { start: 0, end: 2, width: 2 });
  const item = line(1.001, 3);
  assert.equal(boundaryTime(item, 'start', -1, 5), 0);
  assert.equal(boundaryTime(item, 'start', 10, 5), 2.999);
  assert.equal(boundaryTime(item, 'end', 0, 5), 1.002);
  assert.equal(boundaryTime(item, 'end', 9, 5.1234), 5.123);
  assert.equal(boundaryTime(item, 'start', 2.1116, 5), 2.112);
});

test('difficulty priorities combine evidence, exclude routine drafts and respect confirmation', () => {
  const project = newProject();
  const normal = line(0, 2, '今日は');
  const weak = line(2, 4, 'わかりました');
  weak.words = [{ text: 'わかり', confidence: 0.2 }];
  const duplicate = line(4, 4.2, 'わかりました。');
  const invalid = line(6, 6, '');
  project.lines = [normal, weak, duplicate, invalid];
  const audit = projectAudit(project);
  assert.deepEqual(audit.difficult.map((entry) => entry.id), [invalid.id, duplicate.id, weak.id]);
  assert.match(audit.difficult[2].signals[0].message, /わかり/);
  weak.reviewed = true; duplicate.reviewed = true;
  assert.deepEqual(projectAudit(project).difficult.map((entry) => entry.id), [invalid.id]);
});
