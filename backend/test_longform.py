"""Contract and boundary regression tests, without downloading or loading ASR."""

import tempfile
import unittest
import wave
from pathlib import Path
from unittest.mock import patch

import numpy as np
from fastapi.testclient import TestClient

from backend.audio import SAMPLE_RATE, merge_speech_ranges, offset_segments, prepare_audio
from backend.models import decoding_options
from backend.server import app, external_chunks


class SegmentationTests(unittest.TestCase):
    def test_continuous_speech_is_bounded_and_no_samples_disappear(self):
        chunks = merge_speech_ranges([{"start": 0, "end": 95 * SAMPLE_RATE}], 95 * SAMPLE_RATE)
        self.assertEqual(sum(chunk["end"] - chunk["start"] for chunk in chunks), 95 * SAMPLE_RATE)
        self.assertTrue(all(0 < chunk["end"] - chunk["start"] <= 28 * SAMPLE_RATE for chunk in chunks))
        self.assertTrue(all(first["end"] == second["start"] for first, second in zip(chunks, chunks[1:])))
        self.assertEqual(chunks[-1]["end"], 95 * SAMPLE_RATE)

    def test_overlapping_vad_padding_does_not_duplicate_speech(self):
        chunks = merge_speech_ranges([{"start": 100, "end": 400000}, {"start": 399000, "end": 500000}], 500000)
        self.assertEqual(chunks[0]["start"], 100)
        self.assertEqual(chunks[-1]["end"], 500000)
        self.assertTrue(all(first["end"] <= second["start"] for first, second in zip(chunks, chunks[1:])))

    def test_original_timeline_is_preserved_after_long_silence(self):
        rows, clamped = offset_segments([{"startMs": 200, "endMs": 1000, "text": "確認", "words": [
            {"startMs": 300, "endMs": 900, "text": "確認"}]}], 120 * SAMPLE_RATE, 122 * SAMPLE_RATE, 200)
        self.assertEqual((rows[0]["startMs"], rows[0]["endMs"]), (120200, 121000))
        self.assertEqual(rows[0]["words"][0]["startMs"], 120300)
        self.assertEqual(clamped, 0)

    def test_decoder_overshoot_is_bounded_and_audited(self):
        rows, clamped = offset_segments([{"startMs": -50, "endMs": 5000, "text": "確認", "words": []}],
                                       120 * SAMPLE_RATE, 122 * SAMPLE_RATE, 200)
        self.assertEqual((rows[0]["startMs"], rows[0]["endMs"]), (120000, 122000))
        self.assertEqual(clamped, 2)
        with self.assertRaises(ValueError):
            offset_segments([{"startMs": 1000, "endMs": 100, "words": []}], 0, SAMPLE_RATE, 1)

    def test_silence_has_no_recognition_windows(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "silence.wav"
            with wave.open(str(path), "wb") as output:
                output.setparams((1, 2, SAMPLE_RATE, 0, "NONE", "not compressed"))
                output.writeframes(np.zeros(SAMPLE_RATE, dtype="<i2").tobytes())
            audio, chunks = prepare_audio(path)
            self.assertEqual(len(audio), SAMPLE_RATE)
            self.assertEqual(chunks, [])

    def test_longform_disables_previous_context_and_internal_vad(self):
        standard = decoding_options("large-v3")
        longform = decoding_options("large-v3", profile="longform")
        self.assertNotIn("condition_on_previous_text", standard)
        self.assertTrue(standard["vad_filter"])
        self.assertFalse(longform["condition_on_previous_text"])
        self.assertFalse(longform["vad_filter"])

    def test_worker_wav_preserves_original_pcm_samples(self):
        expected = np.array([-32768, -24000, -1, 0, 1, 24000, 32767], dtype="<i2")
        audio = expected.astype(np.float32) / 32768

        def inspect_request(request):
            with wave.open(request["files"][0], "rb") as source:
                actual = np.frombuffer(source.readframes(source.getnframes()), dtype="<i2")
                np.testing.assert_array_equal(actual, expected)
            return {"chunks": []}

        with patch("backend.server.run_worker", side_effect=inspect_request):
            external_chunks(audio, [{"start": 0, "end": len(audio)}], "reazonspeech-k2-v2")


class ApiTests(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(app)

    def test_old_request_defaults_to_standard_and_temp_file_is_removed(self):
        paths = []

        def recognize(path, model, search, hotwords, profile):
            self.assertEqual(profile, "standard")
            self.assertEqual(Path(path).read_bytes(), b"test audio")
            paths.append(path)
            return {"segments": []}

        with patch("backend.server.recognize", side_effect=recognize):
            result = self.client.post("/transcribe", files={"audio": ("speech.wav", b"test audio")})
        self.assertEqual(result.status_code, 200)
        self.assertFalse(Path(paths[0]).exists())

    def test_empty_upload_and_unsupported_combinations_fail_before_inference(self):
        self.assertEqual(self.client.post("/transcribe", files={"audio": ("empty.wav", b"")}).status_code, 400)
        for options in ({"model_size": "unknown"}, {"profile": "invalid"},
                        {"model_size": "kotoba-v2", "profile": "longform"},
                        {"model_size": "qwen3-asr-1.7b", "profile": "longform", "search": "expanded"},
                        {"model_size": "reazonspeech-k2-v2", "profile": "longform", "hotwords": "東京"}):
            self.assertEqual(self.client.post("/transcribe", data=options, files={"audio": ("x.wav", b"x")}).status_code, 400)

    def test_missing_runtime_is_actionable_and_health_remains_available(self):
        missing = {"available": False, "error": "run python backend/setup_asr.py"}
        with patch("backend.server.runtime_status", return_value=missing):
            health = self.client.get("/health").json()
            self.assertTrue(health["ok"])
            self.assertNotIn("qwen3-asr-1.7b", health["model_ids"])
            result = self.client.post("/transcribe", data={"model_size": "qwen3-asr-1.7b", "profile": "longform"},
                                      files={"audio": ("x.wav", b"x")})
            self.assertEqual(result.status_code, 503)
            self.assertIn("setup_asr.py", result.text)

    def test_alignment_failure_does_not_return_fabricated_timestamps(self):
        with patch("backend.server.recognize", side_effect=RuntimeError("Qwen alignment failed")):
            result = self.client.post("/transcribe", files={"audio": ("x.wav", b"x")})
        self.assertEqual(result.status_code, 502)
        self.assertNotIn("segments", result.json())


if __name__ == "__main__":
    unittest.main()
