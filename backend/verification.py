"""Frozen, reference-free rules for local longform verification."""

import math
import unicodedata

import numpy as np

STRATEGIES = ("cross_model", "repair_only")
RULES = {
    "version": 1, "sparse_min_seconds": 15, "sparse_characters_per_second": 2,
    "empty_min_seconds": 3, "disagreement_threshold": 0.15,
    "repair_max_seconds": 15, "repair_search_seconds": 2,
    "repair_frame_ms": 20, "repair_length_ratio": 1.5, "max_characters_per_second": 10,
    "whisper_min_avg_logprob": -1.0, "whisper_max_no_speech_prob": 0.6,
    "whisper_max_compression_ratio": 2.4,
}


def normalize(text):
    return "".join(c for c in unicodedata.normalize("NFKC", text)
                   if not c.isspace() and not unicodedata.category(c).startswith("P"))


def disagreement(first, second):
    first, second = normalize(first), normalize(second)
    previous = list(range(len(second) + 1))
    for i, expected in enumerate(first, 1):
        row = [i]
        for j, actual in enumerate(second, 1):
            row.append(min(previous[j] + 1, row[-1] + 1, previous[j - 1] + (expected != actual)))
        previous = row
    return previous[-1] / max(1, len(first), len(second))


def review_reasons(primary, contrast, duration, strategy="cross_model"):
    count = len(normalize(primary))
    reasons = []
    if duration > RULES["sparse_min_seconds"] and count / duration < RULES["sparse_characters_per_second"]:
        reasons.append("sparse_output")
    if strategy == "cross_model":
        if duration > RULES["empty_min_seconds"] and not count:
            reasons.append("empty_output")
        if disagreement(primary, contrast) > RULES["disagreement_threshold"]:
            reasons.append("decoder_disagreement")
    return reasons


def repair_ranges(audio, sample_rate=16000):
    """Split at the quietest 20 ms frame near 15 s, preserving every sample."""
    limit = RULES["repair_max_seconds"] * sample_rate
    search = RULES["repair_search_seconds"] * sample_rate
    frame = RULES["repair_frame_ms"] * sample_rate // 1000
    start, end = 0, len(audio)
    ranges = []
    while end - start > limit:
        candidates = np.arange(start + limit - search, start + limit - frame, frame, dtype=int)
        energy = [float(np.mean(np.square(audio[c:c + frame]))) for c in candidates]
        cut = int(candidates[int(np.argmin(energy))]) + frame // 2
        ranges.append((start, cut))
        start = cut
    if start < end:
        ranges.append((start, end))
    return ranges


def repair_eligible(original, candidate, duration):
    count = len(normalize(candidate))
    return duration > 0 and count > RULES["repair_length_ratio"] * len(normalize(original)) and count / duration <= RULES["max_characters_per_second"]


def whisper_eligible(segments, duration):
    """Confidence gates select a candidate; they do not prove correctness."""
    text = "".join(segment.text for segment in segments)
    count = len(normalize(text))
    if duration <= 0 or not count or count / duration > RULES["max_characters_per_second"]:
        return False
    for segment in segments:
        values = (segment.avg_logprob, segment.no_speech_prob, segment.compression_ratio)
        if not all(value is not None and math.isfinite(value) for value in values):
            return False
        if (segment.avg_logprob < RULES["whisper_min_avg_logprob"] or
                segment.no_speech_prob >= RULES["whisper_max_no_speech_prob"] or
                segment.compression_ratio > RULES["whisper_max_compression_ratio"]):
            return False
    return bool(segments)
