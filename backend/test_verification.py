"""Verification contracts and failure paths; no model loading or downloads."""

import copy
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import numpy as np
from fastapi.testclient import TestClient

from backend import asr_worker, server
from backend.models import model_capabilities
from backend.verification import (disagreement, normalize, repair_eligible, repair_ranges,
                                  review_reasons, whisper_eligible)


def native_segment(**changes):
    fields = dict(start=1.0, end=4.0, text="皆さん、日本語の確認です。", avg_logprob=-0.3,
                  no_speech_prob=0.1, compression_ratio=1.2, words=[SimpleNamespace(
                      start=1.0, end=2.0, word="皆さん", probability=0.9)])
    return SimpleNamespace(**(fields | changes))


class RulesTests(unittest.TestCase):
    def test_normalization_and_disagreement_do_not_rewrite_spelling(self):
        self.assertEqual(normalize(" Ａ、暮し。 "), "A暮し")
        self.assertEqual(disagreement("確認。", "確認"), 0)
        self.assertEqual(disagreement("", ""), 0)
        self.assertEqual(disagreement("確認", ""), 1)
        self.assertGreater(disagreement("暮し", "暮らし"), 0)

    def test_sparse_empty_and_disagreement_triggers_are_distinct(self):
        self.assertEqual(review_reasons("短い", "短い", 26, "repair_only"), ["sparse_output"])
        self.assertEqual(review_reasons("", "", 4, "repair_only"), [])
        self.assertEqual(review_reasons("", "", 4), ["empty_output"])
        self.assertEqual(review_reasons("確認", "別の言葉", 2), ["decoder_disagreement"])
        self.assertEqual(review_reasons("", "", 3), [])

    def test_quiet_splits_preserve_samples_and_do_not_exceed_fifteen_seconds(self):
        audio = np.ones(95 * 16000, dtype=np.float32)
        audio[14 * 16000:14 * 16000 + 320] = 0
        ranges = repair_ranges(audio)
        self.assertEqual(ranges[0][1], 14 * 16000 + 160)
        self.assertEqual(ranges[0][0], 0)
        self.assertEqual(ranges[-1][1], len(audio))
        self.assertTrue(all(0 < end - start <= 240000 for start, end in ranges))
        self.assertTrue(all(first[1] == second[0] for first, second in zip(ranges, ranges[1:])))
        self.assertEqual(sum(end - start for start, end in ranges), len(audio))
        self.assertEqual(repair_ranges(np.zeros(0)), [])

    def test_longer_text_alone_does_not_bypass_repair_rate_gate(self):
        self.assertTrue(repair_eligible("短い", "これは追加された音声です", 10))
        self.assertFalse(repair_eligible("短い", "", 10))
        self.assertFalse(repair_eligible("短い", "文" * 101, 10))
        self.assertFalse(repair_eligible("短い", "短い", 10))

    def test_whisper_confidence_gates_include_nonfinite_and_boundary_values(self):
        self.assertTrue(whisper_eligible([native_segment(avg_logprob=-1.0, compression_ratio=2.4)], 26))
        for fields in ({"avg_logprob": -1.01}, {"no_speech_prob": 0.6},
                       {"compression_ratio": 2.41}, {"avg_logprob": float("nan")},
                       {"no_speech_prob": None}, {"text": ""}):
            self.assertFalse(whisper_eligible([native_segment(**fields)], 26))
        self.assertFalse(whisper_eligible([], 26))

    def test_worker_preserves_original_when_repair_fails(self):
        with patch.object(asr_worker, "reazon_text", side_effect=["短い", "短い", RuntimeError("decode failed")]):
            result, check = asr_worker.verified_reazon({"primary": object(), "greedy": object()},
                                                      np.zeros(26 * 16000), 16000, "cross_model")
        self.assertEqual(result[0]["text"], "短い")
        self.assertEqual(check["selected"], "original")
        self.assertIn("decode failed", check["repair"]["error"])

    def test_model_cache_does_not_mix_decoders_or_cache_directories(self):
        import sys
        factory = SimpleNamespace(from_transducer=lambda **options: SimpleNamespace(options=options))
        with patch.dict(sys.modules, {"sherpa_onnx": SimpleNamespace(OfflineRecognizer=factory)}), \
                patch.object(asr_worker, "snapshot", return_value="."), \
                patch.object(asr_worker, "_resident", None), patch.object(asr_worker, "_resident_id", None):
            enhanced, hit = asr_worker.load_model("reazonspeech-k2-v2", ".cache/one", True)
            same, reused = asr_worker.load_model("reazonspeech-k2-v2", ".cache/one", True)
            self.assertFalse(hit)
            self.assertTrue(reused)
            self.assertIs(same, enhanced)
            self.assertEqual(enhanced["primary"].options["decoding_method"], "modified_beam_search")
            plain, reused = asr_worker.load_model("reazonspeech-k2-v2", ".cache/one")
            self.assertFalse(reused)
            self.assertEqual(plain["primary"].options["decoding_method"], "greedy_search")
            moved, reused = asr_worker.load_model("reazonspeech-k2-v2", ".cache/two")
            self.assertFalse(reused)
            self.assertIsNot(moved, plain)

    def test_failed_contrast_does_not_discard_successful_primary(self):
        with patch.object(asr_worker, "reazon_text", side_effect=["確認", RuntimeError("contrast failed"), "確認"]):
            result, check = asr_worker.verified_reazon({"primary": object(), "greedy": object()},
                                                      np.zeros(4 * 16000), 16000, "cross_model")
        self.assertEqual(result[0]["text"], "確認")
        self.assertIn("contrast_failed", check["reasons"])
        self.assertIn("contrast failed", check["contrast"]["error"])


class IntegrationTests(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(server.app)
        self.chunk = {"start": 160000, "end": 576000, "hard_cut": False}
        self.original = asr_worker.speech_segment("短い", 0, 26000)
        self.repair = asr_worker.speech_segment("これは補った候補です", 0, 26000)
        self.check = {"chunk_index": 0, "reasons": ["sparse_output"],
                      "original": {"text": "短い", "segments": [self.original]},
                      "repair": {"text": self.repair["text"], "segments": [self.repair], "eligible": True},
                      "selected": "repair", "selection_reason": "repair_passed_length_gates"}

    def recognize_with(self, factory):
        response = {"chunks": [[self.repair]], "quality_checks": [copy.deepcopy(self.check)],
                    "timing": {"model_load_seconds": 0, "model_cache_hit": False, "alignment_seconds": 0}, "versions": {}}
        with patch.object(server, "prepare_audio", return_value=(np.zeros(40 * 16000), [self.chunk])), \
                patch.object(server, "external_chunks", return_value=response), \
                patch.object(server, "stop_worker") as stop, \
                patch.object(server, "_loaded_model", None), patch.object(server, "_loaded_key", None), \
                patch("faster_whisper.WhisperModel", side_effect=factory):
            result = server.recognize("unused.wav", "reazonspeech-k2-v2", profile="longform_verified")
            self.assertTrue(stop.called)
            return result

    def test_api_advertises_only_supported_profiles_and_preserves_old_defaults(self):
        self.assertIn("longform_verified", model_capabilities("reazonspeech-k2-v2")["profiles"])
        for model in ("small", "large-v3", "qwen3-asr-1.7b", "kotoba-v2"):
            self.assertNotIn("longform_verified", model_capabilities(model)["profiles"])
            response = self.client.post("/transcribe", data={"model_size": model, "profile": "longform_verified"},
                                        files={"audio": ("x.wav", b"x")})
            self.assertEqual(response.status_code, 400)
        self.assertEqual(self.client.get("/health").json()["api_version"], 4)
        with patch.object(server, "recognize", return_value={"segments": []}) as recognize:
            self.assertEqual(self.client.post("/transcribe", files={"audio": ("x.wav", b"x")}).status_code, 200)
            self.assertEqual(recognize.call_args.args[1:], ("small", "standard", "", "standard"))

    def test_review_selects_whisper_and_maps_all_candidates_to_source_time(self):
        result = self.recognize_with(lambda *args, **kwargs: SimpleNamespace(
            transcribe=lambda *args, **kwargs: (iter([native_segment()]), None)))
        self.assertEqual(result["timestamp_type"], "mixed")
        self.assertEqual(result["segments"][0]["startMs"], 11000)
        self.assertEqual(result["segments"][0]["words"][0]["startMs"], 11000)
        check = result["quality_checks"][0]
        self.assertEqual(check["selected"], "whisper")
        self.assertEqual(check["original"]["segments"][0]["startMs"], 10000)
        self.assertEqual(check["whisper"]["segments"][0]["endMs"], 14000)

    def test_missing_fallback_keeps_repair_and_exposes_failure(self):
        def unavailable(*args, **kwargs):
            raise RuntimeError("cached model missing")
        result = self.recognize_with(unavailable)
        self.assertEqual(result["segments"][0]["text"], self.repair["text"])
        self.assertEqual(result["quality_checks"][0]["selected"], "repair")
        self.assertIn("cached model missing", result["quality_checks"][0]["whisper"]["error"])

    def test_rejected_whisper_does_not_replace_safe_candidate(self):
        result = self.recognize_with(lambda *args, **kwargs: SimpleNamespace(
            transcribe=lambda *args, **kwargs: (iter([native_segment(no_speech_prob=0.9)]), None)))
        self.assertEqual(result["quality_checks"][0]["selected"], "repair")
        self.assertFalse(result["quality_checks"][0]["whisper"]["eligible"])

    def test_nonfinite_confidence_can_be_saved_as_strict_json(self):
        import json
        result = self.recognize_with(lambda *args, **kwargs: SimpleNamespace(
            transcribe=lambda *args, **kwargs: (iter([native_segment(avg_logprob=float("nan"))]), None)))
        json.dumps(result, allow_nan=False)
        self.assertIsNone(result["quality_checks"][0]["whisper"]["metrics"][0]["avg_logprob"])

    def test_no_flags_does_not_load_whisper(self):
        with patch("faster_whisper.WhisperModel") as model, patch.object(server, "stop_worker") as stop:
            server.verify_with_whisper(np.zeros(16000), [], [], [])
            model.assert_not_called()
            stop.assert_not_called()

    def test_strategy_validation_and_enhanced_request_are_explicit(self):
        for options in ({"verification_strategy": "invalid"}, {"verification_strategy": "repair_only"}):
            self.assertEqual(self.client.post("/transcribe", data=options, files={"audio": ("x.wav", b"x")}).status_code, 400)
        with patch.object(server, "recognize", return_value={"segments": []}) as recognize, \
                patch.object(server, "runtime_status", return_value={"available": True}):
            response = self.client.post("/transcribe", data={"model_size": "reazonspeech-k2-v2",
                "profile": "longform_verified", "verification_strategy": "repair_only"}, files={"audio": ("x.wav", b"x")})
            self.assertEqual(response.status_code, 200)
            self.assertEqual(recognize.call_args.args[-1], "repair_only")


if __name__ == "__main__":
    unittest.main()
