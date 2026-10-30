"""Common 16 kHz speech segmentation with positions in the original recording."""

import math

import numpy as np

SAMPLE_RATE = 16000
MAX_CHUNK_SECONDS = 28
VAD_SETTINGS = {"threshold": 0.35, "min_speech_duration_ms": 160,
                "min_silence_duration_ms": 350, "speech_pad_ms": 200,
                "max_speech_duration_s": 27.5}


def merge_speech_ranges(ranges, sample_count, sample_rate=SAMPLE_RATE):
    """Keep pauses inside each window, without overlapping or dropping speech."""
    limit = int(MAX_CHUNK_SECONDS * sample_rate)
    chunks = []
    for item in ranges:
        start = max(chunks[-1]["end"] if chunks else 0, int(item["start"]))
        end = min(sample_count, int(item["end"]))
        if start >= end:
            continue
        if chunks and end - chunks[-1]["start"] <= limit and start - chunks[-1]["end"] <= sample_rate:
            chunks[-1]["end"] = end
            continue
        while start < end:
            stop = min(end, start + limit)
            chunks.append({"start": start, "end": stop, "hard_cut": stop < end})
            start = stop
    return chunks


def prepare_audio(source):
    from faster_whisper.audio import decode_audio
    from faster_whisper.vad import VadOptions, get_speech_timestamps

    try:
        audio = decode_audio(str(source), sampling_rate=SAMPLE_RATE)
    except Exception as error:
        raise ValueError("无法解码音频，请导入有效的音频文件。") from error
    if not len(audio) or not np.isfinite(audio).all():
        raise ValueError("音频为空或包含无效采样。")
    ranges = get_speech_timestamps(audio, VadOptions(**VAD_SETTINGS))
    chunks = merge_speech_ranges(ranges, len(audio))
    return audio, chunks


def offset_segments(segments, start_sample, end_sample, duration):
    """Map chunk-relative times to the source, bounding native decoder overshoot."""
    base = start_sample * 1000 / SAMPLE_RATE
    upper = min(end_sample * 1000 / SAMPLE_RATE, duration * 1000)
    mapped = []
    clamped = 0
    for segment in segments:
        row = {**segment}
        for field in ("startMs", "endMs"):
            value = float(segment[field]) + base
            if not math.isfinite(value):
                raise ValueError("识别返回了无效时间戳。")
            bound = round(min(upper, max(base, value)))
            clamped += abs(bound - value) > 1
            row[field] = bound
        if row["endMs"] < row["startMs"]:
            raise ValueError("识别片段结束时间早于开始时间。")
        words = []
        for word in segment.get("words", []):
            positioned = {**word}
            for field in ("startMs", "endMs"):
                value = float(word[field]) + base
                if not math.isfinite(value):
                    raise ValueError("逐词对齐返回了无效时间戳。")
                positioned[field] = round(min(row["endMs"], max(row["startMs"], value)))
                clamped += abs(positioned[field] - value) > 1
            if positioned["endMs"] < positioned["startMs"]:
                raise ValueError("逐词对齐返回了倒序时间戳。")
            words.append(positioned)
        row["words"] = words
        mapped.append(row)
    return mapped, clamped
