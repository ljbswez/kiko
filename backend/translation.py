"""Offline CPU translation without a remote text API or content keyword filter."""

import importlib.util
from collections import OrderedDict
from copy import deepcopy
import hashlib
import json
import os
import re
import unicodedata

from pydantic import BaseModel, Field, model_validator

from backend.model_store import ModelStore, download_weights, snapshot_directory, weights_ready
from backend.llama_runtime import LlamaRuntime, prepare_runtime, runtime_available

SAKURA_ID = "sakura-galtransl-7b-v3.7"
DEFAULT_TRANSLATION_MODEL = SAKURA_ID

TRANSLATION_SPECS = {
    SAKURA_ID: {
        "label": "Sakura-GalTransl 7B · 日中高质量（6.25 GB）",
        "repository": "SakuraLLM/Sakura-GalTransl-7B-v3.7",
        "revision": "759d76b1745f4428308de6564c5ab710d4358b2e",
        "files": ["Sakura-Galtransl-7B-v3.7.gguf"],
        "size": 6254196608,
        "sha256": "e1ae01b1735cfdcd00a3c7e2e5e06ff3a2756cc0d7592f4b4f5945638a8629f2",
        "engine": "llama.cpp", "directions": [["ja", "zh"]],
        "context": True, "glossary": True, "license": "CC BY-NC-SA 4.0 · 禁止商用",
    },
    "m2m100-418m-int8": {
        "label": "M2M100 418M · INT8 CPU（约 496 MB）",
        "repository": "jncraton/m2m100_418M-ct2-int8",
        "revision": "7c1b2620a4e58dacecbd8bf89cfd6da7eb9eb7b0",
        "files": ["model.bin", "config.json", "shared_vocabulary.json", "sentencepiece.bpe.model"],
        "engine": "ctranslate2", "context": False, "glossary": False, "license": "MIT",
    },
}
LANGUAGES = {"ja": "日语", "zh": "中文", "en": "英语", "ko": "韩语"}


class TranslationLine(BaseModel):
    id: str = Field(min_length=1, max_length=100)
    text: str = Field(max_length=4000)


class ContextLine(BaseModel):
    text: str = Field(max_length=1000)
    translation: str = Field(default="", max_length=1000)


class GlossaryTerm(BaseModel):
    source: str = Field(min_length=1, max_length=100)
    target: str = Field(min_length=1, max_length=100)
    note: str = Field(default="", max_length=200)


class TranslationRequest(BaseModel):
    model: str = "m2m100-418m-int8"  # Preserve API 5 callers; UI selects the recommended model.
    source: str = "ja"
    target: str = "zh"
    lines: list[TranslationLine] = Field(min_length=1, max_length=16)
    before: list[ContextLine] = Field(default_factory=list, max_length=3)
    after: list[ContextLine] = Field(default_factory=list, max_length=3)
    glossary: list[GlossaryTerm] = Field(default_factory=list, max_length=100)
    refresh: bool = False

    @model_validator(mode="after")
    def validate_translation(self):
        if self.model not in TRANSLATION_SPECS:
            raise ValueError("不支持的翻译模型。")
        if self.source not in LANGUAGES or self.target not in LANGUAGES or self.source == self.target:
            raise ValueError("请选择不同的来源与目标语言。")
        if len({item.id for item in self.lines}) != len(self.lines):
            raise ValueError("片段 ID 不能重复。")
        if sum(len(item.text) for item in self.lines) > 16000:
            raise ValueError("每批文字最多 16,000 字符。")
        spec = TRANSLATION_SPECS[self.model]
        if spec.get("directions") and [self.source, self.target] not in spec["directions"]:
            raise ValueError("Sakura 仅支持日语 → 简体中文；其他方向请选择 M2M100。")
        if self.glossary and not spec["glossary"]:
            raise ValueError("M2M100 不支持术语表，请选择 Sakura。")
        if len({term.source for term in self.glossary}) != len(self.glossary):
            raise ValueError("术语表原词不能重复。")
        if any(not term.source.strip() or not term.target.strip() or any(c in term.source + term.target + term.note for c in '\r\n') for term in self.glossary):
            raise ValueError("术语不能为空或包含换行。")
        if sum(len(term.source) + len(term.target) + len(term.note) for term in self.glossary) > 8000:
            raise ValueError("术语表总长度最多 8,000 字符。")
        return self


def translation_available(model_id="m2m100-418m-int8"):
    return runtime_available() if TRANSLATION_SPECS[model_id]["engine"] == "llama.cpp" else all(
        importlib.util.find_spec(name) is not None for name in ("ctranslate2", "sentencepiece"))


def prepare_translation(model_id, cache):
    if model_id == SAKURA_ID:
        # Always retain a CPU runtime for GPU load failure recovery.
        prepare_runtime("cpu")
        prepare_runtime()
    download_weights(model_id, cache, TRANSLATION_SPECS)
    if model_id == SAKURA_ID:
        spec = TRANSLATION_SPECS[model_id]
        file = snapshot_directory(spec, cache) / spec["files"][0]
        with file.open("rb") as source:
            if hashlib.file_digest(source, "sha256").hexdigest() != spec["sha256"]:
                raise RuntimeError("Sakura 权重校验失败，请重新下载。")


class TranslationStore(ModelStore):
    def __init__(self, cache):
        super().__init__(cache, downloader=prepare_translation, registry=TRANSLATION_SPECS)

    def ready(self, model_id):
        if not super().ready(model_id):
            return False
        if model_id == SAKURA_ID:
            spec = TRANSLATION_SPECS[model_id]
            return runtime_available() and (snapshot_directory(spec, self.cache) / spec["files"][0]).stat().st_size == spec["size"]
        return True


def numeric_values(text):
    text = unicodedata.normalize("NFKC", text)
    digits = {char: index for index, char in enumerate("零一二三四五六七八九")}
    digits.update({"〇": 0, "两": 2, "兩": 2})
    units = {"十": 10, "百": 100, "千": 1000, "万": 10000, "億": 100000000, "亿": 100000000}
    values = []
    for match in re.finditer(r"\d+(?:,\d{3})*(?:\.\d+)?|[〇零一二三四五六七八九两兩十百千万億亿]+", text):
        token = match.group()
        if token[0].isdigit():
            values.append(float(token.replace(",", "")))
            continue
        following = text[match.end():match.end() + 1]
        # Exclude words such as 一緒; count explicit number units/counters and standalone numerals.
        if following and following not in "年月日天时時点點分秒階楼樓円元个人個件つ人枚本度歳岁回次章話话錠粒片％%.,，。、:： \n" and not any(char in units for char in token):
            continue
        if not any(char in units for char in token):
            values.append(float("".join(str(digits[char]) for char in token)))
            continue
        total = section = number = 0
        for char in token:
            if char in digits:
                number = number * 10 + digits[char]
            else:
                unit = units[char]
                if unit < 10000:
                    section += (number or 1) * unit
                else:
                    total += (section + number or 1) * unit
                    section = 0
                number = 0
        values.append(float(total + section + number))
    return sorted(values)


def quality_issues(source, translated, glossary=()):
    issues = []
    if source.strip() and not translated.strip():
        return ["空译文"]
    compact = re.sub(r"\s", "", translated)
    if len(compact) >= 12 and (re.search(r"(.)\1{11,}", compact) or re.search(r"(.{2,20})\1{5,}", compact)):
        issues.append("重复输出")
    if len(compact) >= 8 and not any(char.isalnum() for char in compact):
        issues.append("只有符号，没有有效译文")
    if len(compact) > max(80, len(source) * 8):
        issues.append("译文异常过长")
    if numeric_values(source) != numeric_values(translated):
        issues.append("数字可能增减或变化，请核对日期、金额和数量")
    if "円" in source and not any(unit in translated for unit in ("日元", "日圆", "日圓", "円")):
        issues.append("日元币种可能漏译，请核对")
    for term in glossary:
        if term.source in source and term.target not in translated:
            issues.append(f"术语未按指定译法：{term.source} → {term.target}")
    if source.strip() == translated.strip() and re.search(r"[ぁ-ゖァ-ヺ]", source):
        issues.append("疑似未翻译")
    if re.match(r"^(?:抱歉|对不起).{0,12}(?:无法|不能|不便).{0,12}(?:翻译|处理|提供)", translated):
        issues.append("疑似模型拒译，请核对")
    return issues


def severe_issues(issues):
    return any(issue in ("空译文", "重复输出", "只有符号，没有有效译文", "译文异常过长", "疑似未翻译") for issue in issues)


class LocalTranslator:
    def __init__(self):
        self.key = None
        self.model = None
        self.tokenizer = None
        self.llama = LlamaRuntime()
        self._results = OrderedDict()
        self._result_chars = 0
        self.cache_hit = False

    def unload(self):
        self.llama.stop()
        self.model = None
        self.tokenizer = None
        self.key = None

    def translate(self, request, cache):
        # Bounded RAM-only memoization. Include all contextual inputs; never reuse a
        # translation after changing a neighbor, glossary, language or model/cache.
        content = request.model_dump(exclude={"lines", "refresh"})
        content["texts"] = [item.text for item in request.lines]
        content["cache"] = str(os.path.realpath(cache))
        key = hashlib.sha256(json.dumps(content, ensure_ascii=False, sort_keys=True).encode()).hexdigest()
        self.cache_hit = not request.refresh and key in self._results
        if self.cache_hit:
            entry = self._results[key]
            self._results.move_to_end(key)
            return [{**deepcopy(row), "id": item.id, "text": item.text} for item, row in zip(request.lines, entry)]
        results = self._translate(request, cache)
        # Store only completed successful results, including independent warning lists.
        previous = self._results.pop(key, [])
        self._result_chars -= sum(len(row["text"]) + len(row["translation"]) for row in previous)
        self._results[key] = deepcopy(results)
        self._result_chars += sum(len(row["text"]) + len(row["translation"]) for row in results)
        while len(self._results) > 64 or self._result_chars > 200000:
            _, evicted = self._results.popitem(last=False)
            self._result_chars -= sum(len(row["text"]) + len(row["translation"]) for row in evicted)
        return results

    def _translate(self, request, cache):
        spec = TRANSLATION_SPECS[request.model]
        if not weights_ready(spec, cache):
            raise FileNotFoundError("请先下载本地翻译模型，完成后可离线翻译。")
        directory = snapshot_directory(spec, cache)
        if request.model == SAKURA_ID:
            self.model = self.tokenizer = self.key = None
            self.llama.start(directory / spec["files"][0])
            return self.translate_sakura(request)
        self.llama.stop()
        if self.key != str(directory) or self.model is None:
            import ctranslate2
            import sentencepiece

            self.unload()
            self.tokenizer = sentencepiece.SentencePieceProcessor(model_file=str(directory / "sentencepiece.bpe.model"))
            self.model = ctranslate2.Translator(str(directory), device="cpu", compute_type="int8",
                                                inter_threads=1, intra_threads=min(8, os.cpu_count() or 1))
            self.key = str(directory)

        # M2M100 uses a source language prefix and EOS; target language is forced.
        encoded = [self.tokenizer.encode(item.text, out_type=str) if item.text.strip() else [] for item in request.lines]
        if any(len(tokens) > 480 for tokens in encoded):
            raise ValueError("单句超过 480 个模型词元，请拆分该句后重试；未截断原文。")
        positions = [index for index, tokens in enumerate(encoded) if tokens]
        texts = [""] * len(request.lines)
        if positions:
            batches = [[f"__{request.source}__", *encoded[index], "</s>"] for index in positions]
            results = self.model.translate_batch(batches, target_prefix=[[f"__{request.target}__"] for _ in batches],
                                                 beam_size=4, max_batch_size=8, max_input_length=0,
                                                 max_decoding_length=512, repetition_penalty=1.0)
            if len(results) != len(positions):
                raise RuntimeError("翻译片段数量不一致，未应用结果。")
            for index, result in zip(positions, results):
                tokens = result.hypotheses[0]
                if len(tokens) >= 512:
                    raise ValueError("译文达到长度上限，请拆分原句后重试。")
                texts[index] = self.tokenizer.decode([token for token in tokens if token not in
                    {f"__{request.target}__", "<s>", "</s>", "<pad>"}]).strip()
        # A short second decode can recover obvious repetition; never save empty/symbol-only output.
        warnings = [quality_issues(item.text, text) for item, text in zip(request.lines, texts)]
        for index, issues in enumerate(warnings):
            if severe_issues(issues) and encoded[index]:
                retry = self.model.translate_batch([[f"__{request.source}__", *encoded[index], "</s>"]],
                    target_prefix=[[f"__{request.target}__"]], beam_size=1, max_input_length=0,
                    max_decoding_length=512, repetition_penalty=1.15)[0]
                tokens = retry.hypotheses[0]
                if len(tokens) >= 512:
                    raise ValueError("重试译文达到长度上限，请拆分原句。")
                texts[index] = self.tokenizer.decode([token for token in tokens if token not in
                    {f"__{request.target}__", "<s>", "</s>", "<pad>"}]).strip()
                warnings[index] = quality_issues(request.lines[index].text, texts[index])
            if severe_issues(warnings[index]):
                raise ValueError(f"片段 {request.lines[index].id} 翻译异常：{'；'.join(warnings[index])}。未应用结果，请改用 Sakura 或拆分原句。")
        return [{"id": item.id, "text": item.text, "translation": text, "warnings": issues}
                for item, text, issues in zip(request.lines, texts, warnings)]

    def sakura_messages(self, request, strict=False):
        system = ("你是一个视觉小说翻译模型，可以通顺地使用给定的术语表将日文翻译成简体中文，"
                  "并联系上下文正确使用人称代词，注意不要混淆使役态和被动态的主语和宾语，"
                  "不要擅自添加原文中没有的特殊符号，也不要擅自增加或减少换行。"
                  "仅输出待译文本的译文，不输出说明，不翻译参考上下文。保留否定、数字和原文语气，不省略词语。")
        if strict:
            system += " 每行输入必须恰好对应一行译文；不得用重复符号代替译文。"
        blocks = []
        if request.before:
            blocks.append("前文（日文，仅作理解参考，不要输出译文）：\n" + "\n".join(item.text for item in request.before))
            history = [item.translation for item in request.before if item.translation]
            if history:
                blocks.append("历史翻译：\n" + "\n".join(history))
        if request.after:
            blocks.append("后文（日文，仅作理解参考，不要输出译文）：\n" + "\n".join(item.text for item in request.after))
        blocks.append("参考以下术语表（可为空，格式为src->dst #备注）：\n" + "\n".join(
            f"{term.source}->{term.target}" + (f" #{term.note}" if term.note else "") for term in request.glossary))
        source_lines = [part for item in request.lines for part in item.text.splitlines() if part.strip()]
        if len(source_lines) > 48:
            raise ValueError("每批物理行数超过 48 行，请减少每批句数或拆分原文。")
        blocks.append("根据以上术语表的对应关系和备注，结合历史剧情和上下文，将下面的文本从日文翻译成简体中文：\n" + "\n".join(source_lines))
        return [{"role": "system", "content": system}, {"role": "user", "content": "\n\n".join(blocks)}]

    def sakura_once(self, request, retry=False):
        physical = [[part for part in item.text.splitlines()] for item in request.lines]
        count = sum(bool(part.strip()) for parts in physical for part in parts)
        if not count:
            return [{"id": item.id, "text": item.text, "translation": "", "warnings": []} for item in request.lines]
        output = self.llama.complete(self.sakura_messages(request, strict=retry), retry=retry)
        if output.strip().startswith("```"):
            output = re.sub(r"^```[^\n]*\n|\n```$", "", output.strip())
        translated = [part.strip() for part in output.splitlines() if part.strip()]
        if len(translated) != count:
            raise ValueError("模型输出行数与原文不一致，未应用结果。")
        iterator = iter(translated)
        results = []
        for item, parts in zip(request.lines, physical):
            text = "\n".join(next(iterator) if part.strip() else "" for part in parts)
            issues = quality_issues(item.text, text, request.glossary)
            if severe_issues(issues):
                raise ValueError("模型返回重复、空白或未翻译的异常结果。")
            results.append({"id": item.id, "text": item.text, "translation": text, "warnings": issues})
        return results

    def translate_sakura(self, request):
        try:
            return self.sakura_once(request)
        except ValueError:
            try:
                return self.sakura_once(request, retry=True)
            except ValueError:
                if len(request.lines) == 1:
                    raise
        # If grouping is unreliable, retry individual rows with neighboring source context.
        results = []
        for index, item in enumerate(request.lines):
            before = [*request.before, *[ContextLine(text=line.text[:1000]) for line in request.lines[max(0, index-3):index]]][-3:]
            after = [*[ContextLine(text=line.text[:1000]) for line in request.lines[index+1:index+4]], *request.after][:3]
            single = request.model_copy(update={"lines": [item], "before": before, "after": after})
            results.extend(self.sakura_once(single, retry=True))
        return results
