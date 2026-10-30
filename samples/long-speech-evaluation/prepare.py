"""Download continuous human readings and freeze book references before ASR."""

from concurrent.futures import ThreadPoolExecutor
import hashlib
from html.parser import HTMLParser
import json
from pathlib import Path
import sys
import wave

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "speech-evaluation"))
from evaluate import download, save_json

CATALOG = "https://librivox.org/librivox-multilingual-short-works-collection-003/"
RECORDINGS = [
    {"id": "mangan", "title": "満願", "author": "太宰治", "start": 7.8, "end": 262.7,
     "audio_url": "https://archive.org/download/multilingual_shorts_003_1210_lv/msw003_02_mangan_dazai_um.mp3",
     "reference_url": "https://www.aozora.gr.jp/cards/000035/files/1564_14134.html"},
    {"id": "sennin", "title": "仙人", "author": "芥川龍之介", "start": 7.8, "end": 572.7,
     "audio_url": "https://archive.org/download/multilingual_shorts_003_1210_lv/msw003_01_sennin_akutagawa_um.mp3",
     "reference_url": "https://www.aozora.gr.jp/cards/000879/files/144_15208.html"},
]


class AozoraText(HTMLParser):
    """Extract main text, preserving kanji and excluding ruby reading aids."""

    def __init__(self):
        super().__init__()
        self.depth = 0
        self.hidden = 0
        self.parts = []

    def handle_starttag(self, tag, attrs):
        if not self.depth:
            if tag == "div" and dict(attrs).get("class") == "main_text":
                self.depth = 1
            return
        if tag == "div":
            self.depth += 1
        if tag in {"rt", "rp"}:
            self.hidden += 1
        if tag == "br":
            self.parts.append("\n")

    def handle_endtag(self, tag):
        if not self.depth:
            return
        if tag == "div":
            self.depth -= 1
        if tag in {"rt", "rp"}:
            self.hidden -= 1

    def handle_data(self, text):
        if self.depth and not self.hidden:
            self.parts.append(text)

    def lines(self):
        return [line.strip() for line in "".join(self.parts).splitlines() if line.strip()]


def main():
    from faster_whisper.audio import decode_audio
    import numpy as np

    sources = HERE / "sources"
    audio_dir = HERE / "audio"
    sources.mkdir(exist_ok=True)
    audio_dir.mkdir(exist_ok=True)
    tasks = [(entry["audio_url"], sources / f"{entry['id']}.mp3") for entry in RECORDINGS]
    tasks += [(entry["reference_url"], sources / f"{entry['id']}.html") for entry in RECORDINGS]
    with ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(lambda task: download(*task), tasks))
    manifest = {
        "title": "连续长音频识别对比", "publisher": "LibriVox / Aozora Bunko",
        "source_page": CATALOG, "description": "两段不同长度的连续真人日语文学朗读，朗读者均为 ekzemplaro，无拼接或循环。",
        "reference_url": CATALOG, "terms": "https://librivox.org/pages/public-domain/",
        "reference_method": "原文从 LibriVox 指向的青空文库正文提取，排除注音、网页元信息及未朗读的作品落款日期，保留原有书写。识别时不提供原文或关键词。",
        "preparation": "固定裁掉两端制作说明和标题，不改变正文。裁剪边界用独立的首尾短片预检定位并留静音余量，所有模型共用同一 WAV。预检文字不作为参考答案。",
        "source_files": [], "clips": [],
    }
    for entry in RECORDINGS:
        name = entry["id"]
        parser = AozoraText()
        parser.feed((sources / f"{name}.html").read_bytes().decode("shift_jis"))
        lines = parser.lines()
        if name == "sennin":
            assert lines[-1] == "（大正十一年三月）"
            lines.pop()
        if not lines:
            raise ValueError(f"Empty reference: {name}")
        samples = decode_audio(str(sources / f"{name}.mp3"))
        clip = samples[round(entry["start"] * 16000):round(entry["end"] * 16000)]
        pcm = np.clip(np.rint(clip * 32768), -32768, 32767).astype("<i2")
        path = audio_dir / f"{name}.wav"
        with wave.open(str(path), "wb") as output:
            output.setnchannels(1)
            output.setsampwidth(2)
            output.setframerate(16000)
            output.writeframes(pcm.tobytes())
        manifest["source_files"] += [f"sources/{name}.mp3", f"sources/{name}.html"]
        manifest["clips"].append({**entry, "filename": path.name, "description": f"{entry['author']}《{entry['title']}》连续真人朗读",
                                  "reader": "ekzemplaro", "duration_seconds": len(clip) / 16000,
                                  "audio_sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
                                  "reference_lines": lines})
        print(name, f"{len(clip) / 16000:.2f}s", f"{len(lines)} paragraphs", flush=True)
    save_json(HERE / "manifest.json", manifest)
    print("References frozen before benchmark; no model output used as reference.", flush=True)


if __name__ == "__main__":
    main()
