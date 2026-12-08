"""
听力音频引擎（基于 edge-tts + 纯 Python MP3 帧拼接，无需安装系统级 ffmpeg）
功能：
1. 单句/单词即时点读发音（带本地磁盘缓存 data/tts_cache/）
2. 批量生成听力磨耳朵 MP3 音频包（支持自定义朗读模板、语速、停顿静音帧）
3. 清晰友好的中文网络/代理错误提示
"""

from __future__ import annotations

import asyncio
import hashlib
import re
import threading
import time
import uuid
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any

import edge_tts

from storage import AUDIO_EXPORTS_DIR, TTS_CACHE_DIR

EN_VOICES = [
    {"id": "en-US-JennyNeural", "label": "美音女声 Jenny（自然清晰，推荐）"},
    {"id": "en-US-AriaNeural", "label": "美音女声 Aria（柔和标准）"},
    {"id": "en-US-GuyNeural", "label": "美音男声 Guy（沉稳清晰）"},
    {"id": "en-US-AndrewNeural", "label": "美音男声 Andrew（亲切自然）"},
]

ZH_VOICES = [
    {"id": "zh-CN-XiaoxiaoNeural", "label": "中文女声 晓晓（自然标准，推荐）"},
    {"id": "zh-CN-YunxiNeural", "label": "中文男声 云希（清晰平稳）"},
]

RATE_OPTIONS = {
    "0.8": "-20%",
    "0.9": "-10%",
    "1.0": "+0%",
    "1.15": "+15%",
}

# MPEG Layer III 码率表 (kbps)
_BITRATES_MPEG1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0]
_BITRATES_MPEG2_L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0]

# 采样率表 (Hz)
_SAMPLE_RATES = {
    3: [44100, 48000, 32000, 0],  # MPEG 1
    2: [22050, 24000, 16000, 0],  # MPEG 2
    0: [11025, 12000, 8000, 0],   # MPEG 2.5
}


@dataclass(frozen=True)
class Mp3Format:
    version_id: int
    layer: int
    bitrate_idx: int
    sample_rate_idx: int
    channel_mode: int
    bitrate_bps: int
    sample_rate: int
    samples_per_frame: int

    @property
    def frame_duration_sec(self) -> float:
        return self.samples_per_frame / float(self.sample_rate)

    @property
    def frame_size_no_padding(self) -> int:
        factor = 144 if self.version_id == 3 else 72
        return int(factor * self.bitrate_bps / self.sample_rate)

    def make_silent_frame(self) -> bytes:
        """生成一帧参数完全匹配、PCM 解码为纯静音的 Layer III 帧。"""
        b0 = 0xFF
        # protection_bit = 1 表示无 CRC 校验
        b1 = 0xE0 | (self.version_id << 3) | (self.layer << 1) | 0x01
        # padding = 0
        b2 = (self.bitrate_idx << 4) | (self.sample_rate_idx << 2)
        b3 = self.channel_mode << 6
        header = bytes([b0, b1, b2, b3])
        payload_len = max(0, self.frame_size_no_padding - 4)
        return header + (b"\x00" * payload_len)


def _strip_id3_tags(data: bytes) -> bytes:
    """去除首尾 ID3v2 / ID3v1 标签，只保留纯 MPEG 音频流。"""
    start = 0
    end = len(data)

    # 跳过 ID3v2 头部（可能连续多个）
    while end - start >= 10 and data[start : start + 3] == b"ID3":
        size = (
            ((data[start + 6] & 0x7F) << 21)
            | ((data[start + 7] & 0x7F) << 14)
            | ((data[start + 8] & 0x7F) << 7)
            | (data[start + 9] & 0x7F)
        )
        has_footer = (data[start + 5] & 0x10) != 0
        start += 10 + size + (10 if has_footer else 0)

    # 去除尾部 ID3v1 标签
    if end - start >= 128 and data[end - 128 : end - 125] == b"TAG":
        end -= 128

    return data[start:end]


def _parse_frame_header(data: bytes, offset: int) -> tuple[Mp3Format, int] | None:
    if offset + 4 > len(data):
        return None
    b0, b1, b2, b3 = data[offset], data[offset + 1], data[offset + 2], data[offset + 3]
    if b0 != 0xFF or (b1 & 0xE0) != 0xE0:
        return None

    version_id = (b1 >> 3) & 0x03
    layer = (b1 >> 1) & 0x03
    if version_id == 1 or layer != 1:  # 只处理标准 Layer III (MP3)
        return None

    bitrate_idx = (b2 >> 4) & 0x0F
    sample_rate_idx = (b2 >> 2) & 0x03
    padding = (b2 >> 1) & 0x01
    channel_mode = (b3 >> 6) & 0x03

    if bitrate_idx in (0, 15) or sample_rate_idx == 3:
        return None

    bitrates = _BITRATES_MPEG1_L3 if version_id == 3 else _BITRATES_MPEG2_L3
    bitrate_kbps = bitrates[bitrate_idx]
    sample_rate = _SAMPLE_RATES[version_id][sample_rate_idx]
    if bitrate_kbps <= 0 or sample_rate <= 0:
        return None

    bitrate_bps = bitrate_kbps * 1000
    samples_per_frame = 1152 if version_id == 3 else 576
    factor = 144 if version_id == 3 else 72
    frame_size = int(factor * bitrate_bps / sample_rate) + padding
    if frame_size < 8 or offset + frame_size > len(data):
        return None

    fmt = Mp3Format(
        version_id=version_id,
        layer=layer,
        bitrate_idx=bitrate_idx,
        sample_rate_idx=sample_rate_idx,
        channel_mode=channel_mode,
        bitrate_bps=bitrate_bps,
        sample_rate=sample_rate,
        samples_per_frame=samples_per_frame,
    )
    return fmt, frame_size


def extract_mp3_frames(mp3_bytes: bytes) -> tuple[bytes, Mp3Format | None, float]:
    """
    从 MP3 字节流中提取干净的 MPEG Layer III 帧（去除 ID3 与 Xing/Info 头帧）。
    返回：(拼接后的纯帧字节, 首个有效帧格式, 音频总时长秒数)
    """
    raw = _strip_id3_tags(mp3_bytes)
    n = len(raw)
    i = 0
    chunks: list[bytes] = []
    detected_fmt: Mp3Format | None = None
    total_duration = 0.0

    while i < n - 4:
        parsed = _parse_frame_header(raw, i)
        if parsed is None:
            i += 1
            continue

        fmt, frame_size = parsed
        frame_bytes = raw[i : i + frame_size]

        # 跳过 VBR 信息头帧（Xing / Info / VBRI），避免拼接后播放器显示错误时长
        if not chunks and (
            b"Xing" in frame_bytes[:48]
            or b"Info" in frame_bytes[:48]
            or b"VBRI" in frame_bytes[:48]
        ):
            i += frame_size
            continue

        if detected_fmt is None:
            detected_fmt = fmt

        chunks.append(frame_bytes)
        total_duration += fmt.frame_duration_sec
        i += frame_size

    if not chunks:
        # 极端兜底：未识别到帧头时原样返回
        return raw, None, 0.0

    return b"".join(chunks), detected_fmt, total_duration


def generate_silence_mp3(fmt: Mp3Format, seconds: float) -> tuple[bytes, float]:
    """根据给定 Mp3Format 生成指定秒数的静音 MP3 帧。"""
    if seconds <= 0:
        return b"", 0.0
    frame_count = max(1, int(round(seconds / fmt.frame_duration_sec)))
    silent_frame = fmt.make_silent_frame()
    return silent_frame * frame_count, frame_count * fmt.frame_duration_sec


def _default_edge_tts_format() -> Mp3Format:
    """edge-tts 默认输出格式：MPEG2 Layer III, 24000 Hz, 48 kbps, Mono。"""
    return Mp3Format(
        version_id=2,
        layer=1,
        bitrate_idx=6,
        sample_rate_idx=1,
        channel_mode=3,
        bitrate_bps=48000,
        sample_rate=24000,
        samples_per_frame=576,
    )


def format_tts_error(exc: Exception) -> str:
    """将 edge-tts 异常转换为零基础用户能看懂的中文提示。"""
    msg = str(exc).lower()
    if "no audio was received" in msg:
        return "微软语音服务未返回音频内容，可能是该条文本格式异常或接口临时波动，请稍后重试。"
    if any(k in msg for k in ("connect", "timeout", "dns", "getaddrinfo", "socket", "network", "aiohttp")):
        return "无法连接到微软语音服务（edge-tts），请检查电脑网络是否畅通，或排查是否开启了代理/VPN 导致拦截。"
    if "403" in msg or "401" in msg or "ssl" in msg or "certificate" in msg:
        return "微软语音服务连接被拒绝或证书校验失败，如开启了代理软件请尝试切换节点或直连后再试。"
    return f"语音合成失败：{exc}"


def prepare_word_for_tts(word: str) -> str:
    """将单词/短语处理为适合自然朗读的英文文本。"""
    text = (word or "").strip()
    # 斜杠分隔的多种表达改成逗号停顿，避免读出 "slash"
    text = re.sub(r"\s*/\s*", ", ", text)
    text = re.sub(r"\s+", " ", text)
    return text.strip(" ,;")


def prepare_zh_for_tts(meaning: str) -> str:
    """将中文界面意思处理为适合自然朗读的中文文本。"""
    text = (meaning or "").strip()
    text = re.sub(r"\s*/\s*", "，", text)
    text = text.replace("（", "，").replace("）", "")
    text = text.replace("(", "，").replace(")", "")
    text = re.sub(r"[，,]{2,}", "，", text)
    return text.strip(" ，,")


def extract_example_for_tts(example: str) -> tuple[str, str]:
    """
    智能解析“生活延伸与超短例句”：
    - 如为 `Let's have a quick chat.（咱们简单聊两句。）`，提取纯英文例句用英文语音朗读；
    - 如为中文说明（如 `原形 schedule 表示日程表。`），使用中文语音朗读（晓晓支持中英混读）。
    返回：(朗读文本, 'en' | 'zh')
    """
    raw = (example or "").strip()
    if not raw:
        return "", "en"

    # 若包含中文括号，优先检查括号前是否为独立英文例句
    prefix = re.split(r"[（(\u4e00-\u9fff]", raw, maxsplit=1)[0].strip()
    en_words_in_prefix = re.findall(r"[A-Za-z][A-Za-z'\-]*", prefix)
    has_cjk_in_raw = bool(re.search(r"[\u4e00-\u9fff]", raw))

    if len(en_words_in_prefix) >= 2:
        return prefix, "en"

    if not has_cjk_in_raw and len(en_words_in_prefix) >= 1:
        return raw, "en"

    # 中文延伸说明
    return prepare_zh_for_tts(raw), "zh"


def _cache_file_path(text: str, voice: str, rate: str) -> Path:
    TTS_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256(f"{voice}|{rate}|{text}".encode("utf-8")).hexdigest()[:28]
    return TTS_CACHE_DIR / f"{digest}.mp3"


async def _synthesize_edge_tts_async(text: str, voice: str, rate: str) -> bytes:
    """调用 edge-tts 合成音频，自带本地缓存与重试机制。"""
    cleaned = (text or "").strip()
    if not cleaned:
        return b""

    cache_path = _cache_file_path(cleaned, voice, rate)
    if cache_path.exists() and cache_path.stat().st_size > 128:
        return cache_path.read_bytes()

    last_exc: Exception | None = None
    for attempt in range(3):
        try:
            communicate = edge_tts.Communicate(text=cleaned, voice=voice, rate=rate)
            chunks: list[bytes] = []
            async for chunk in communicate.stream():
                if chunk.get("type") == "audio" and chunk.get("data"):
                    chunks.append(chunk["data"])
            audio_bytes = b"".join(chunks)
            if len(audio_bytes) < 64:
                raise RuntimeError("No audio was received from edge-tts.")
            # 原子写入缓存（独立临时文件名避免并发写冲突）
            tmp_path = cache_path.with_name(f"{cache_path.stem}.{uuid.uuid4().hex[:6]}.tmp")
            tmp_path.write_bytes(audio_bytes)
            tmp_path.replace(cache_path)
            return audio_bytes
        except Exception as exc:
            last_exc = exc
            if attempt < 2:
                await asyncio.sleep(0.6 * (attempt + 1))

    raise RuntimeError(format_tts_error(last_exc or RuntimeError("未知错误")))


def _is_cached_audio_valid(cache_path: Path) -> bool:
    try:
        return cache_path.exists() and cache_path.stat().st_size > 128
    except OSError:
        return False


def synthesize_single_with_cache_info(
    text: str,
    lang: str = "en",
    voice: str | None = None,
    speed: str = "1.0",
) -> tuple[bytes, bool]:
    """同步合成单段语音，并返回 (音频字节, 是否命中本地缓存)。命中缓存时不发起任何网络请求。"""
    cleaned = (text or "").strip()
    if not cleaned:
        return b"", True
    rate = RATE_OPTIONS.get(str(speed), "+0%")
    if not voice:
        voice = "en-US-JennyNeural" if lang == "en" else "zh-CN-XiaoxiaoNeural"
    cache_path = _cache_file_path(cleaned, voice, rate)
    if _is_cached_audio_valid(cache_path):
        return cache_path.read_bytes(), True
    return asyncio.run(_synthesize_edge_tts_async(cleaned, voice, rate)), False


def synthesize_single_sync(
    text: str,
    lang: str = "en",
    voice: str | None = None,
    speed: str = "1.0",
) -> bytes:
    """同步合成单段语音（用于网页点读发音或基础自检）。"""
    audio_bytes, _ = synthesize_single_with_cache_info(text, lang=lang, voice=voice, speed=speed)
    return audio_bytes


# ---------------- 批量导出任务管理 ----------------

_jobs_lock = threading.RLock()
_export_jobs: dict[str, dict[str, Any]] = {}


def _safe_filename_part(text: str) -> str:
    cleaned = re.sub(r'[\\/:*?"<>|\s]+', "_", (text or "").strip())
    return cleaned[:24] or "词库"


def _set_job(job_id: str, **updates: Any) -> None:
    with _jobs_lock:
        if job_id in _export_jobs:
            _export_jobs[job_id].update(updates)


def get_export_job(job_id: str) -> dict[str, Any] | None:
    with _jobs_lock:
        job = _export_jobs.get(job_id)
        return dict(job) if job else None


def list_exported_audio_files() -> list[dict[str, Any]]:
    """列出 audio_exports/ 中已生成的 MP3 文件，按最新时间倒序排列。"""
    AUDIO_EXPORTS_DIR.mkdir(parents=True, exist_ok=True)
    files: list[dict[str, Any]] = []
    for p in AUDIO_EXPORTS_DIR.glob("*.mp3"):
        try:
            stat = p.stat()
            files.append(
                {
                    "filename": p.name,
                    "size_bytes": stat.st_size,
                    "size_mb": round(stat.st_size / (1024 * 1024), 2),
                    "created_at": datetime.fromtimestamp(stat.st_mtime).strftime("%Y-%m-%d %H:%M:%S"),
                    "mtime": stat.st_mtime,
                }
            )
        except OSError:
            continue
    files.sort(key=lambda x: x["mtime"], reverse=True)
    for item in files:
        item.pop("mtime", None)
    return files


def delete_exported_audio(filename: str) -> tuple[bool, str]:
    safe_name = Path(filename).name
    if safe_name != filename or not safe_name.lower().endswith(".mp3"):
        return False, "非法文件名。"
    target = AUDIO_EXPORTS_DIR / safe_name
    if not target.exists():
        return False, "文件不存在。"
    try:
        target.unlink()
        return True, "已删除音频文件。"
    except OSError as exc:
        return False, f"删除失败：{exc}"


async def _build_listening_pack_async(
    job_id: str,
    words: list[dict[str, Any]],
    options: dict[str, Any],
) -> tuple[Path, float, int]:
    en_voice = str(options.get("en_voice") or "en-US-JennyNeural")
    zh_voice = str(options.get("zh_voice") or "zh-CN-XiaoxiaoNeural")
    speed = str(options.get("speed") or "1.0")
    rate = RATE_OPTIONS.get(speed, "+0%")

    en_repeat = max(1, min(5, int(options.get("en_repeat", 2))))
    pause_after_en = max(0.0, min(5.0, float(options.get("pause_after_en", 1.5))))
    include_zh = bool(options.get("include_zh", True))
    pause_after_zh = max(0.0, min(5.0, float(options.get("pause_after_zh", 1.0))))
    include_example = bool(options.get("include_example", True))
    pause_after_example = max(0.0, min(6.0, float(options.get("pause_after_example", 2.0))))
    scope_label = str(options.get("scope_label") or "自定义范围")

    # 收集去重后的待合成文本段
    unique_requests: list[tuple[str, str]] = []
    seen_req: set[tuple[str, str]] = set()
    word_plans: list[dict[str, Any]] = []

    for row in words:
        en_text = prepare_word_for_tts(row.get("单词/短语", ""))
        zh_text = prepare_zh_for_tts(row.get("界面意思", "")) if include_zh else ""
        ex_text, ex_lang = (
            extract_example_for_tts(row.get("生活延伸与超短例句", ""))
            if include_example
            else ("", "en")
        )
        ex_voice = en_voice if ex_lang == "en" else zh_voice

        plan = {
            "raw_word": row.get("单词/短语", ""),
            "en_req": (en_text, en_voice) if en_text else None,
            "zh_req": (zh_text, zh_voice) if zh_text else None,
            "ex_req": (ex_text, ex_voice) if ex_text else None,
        }
        word_plans.append(plan)

        for req in (plan["en_req"], plan["zh_req"], plan["ex_req"]):
            if req and req not in seen_req:
                seen_req.add(req)
                unique_requests.append(req)

    total_segments = max(1, len(unique_requests))
    completed_segments = 0
    audio_map: dict[tuple[str, str], bytes] = {}
    semaphore = asyncio.Semaphore(3)

    _set_job(
        job_id,
        status="running",
        total_words=len(words),
        total_segments=total_segments,
        completed_segments=0,
        progress_pct=5,
        message=f"正在向微软语音服务请求合成 {len(words)} 个词汇...",
    )

    async def fetch_one(req: tuple[str, str]) -> None:
        nonlocal completed_segments
        text, voice = req
        async with semaphore:
            data = await _synthesize_edge_tts_async(text, voice, rate)
            audio_map[req] = data
            completed_segments += 1
            pct = 5 + int((completed_segments / total_segments) * 80)
            _set_job(
                job_id,
                completed_segments=completed_segments,
                progress_pct=min(88, pct),
                message=f"正在合成语音片段 ({completed_segments}/{total_segments})...",
            )

    await asyncio.gather(*(fetch_one(req) for req in unique_requests))

    _set_job(job_id, progress_pct=92, message="正在拼接 MP3 音轨与停顿静音...")

    # 纯 Python 拼接 MP3 帧
    out_chunks: list[bytes] = []
    base_fmt: Mp3Format | None = None
    total_duration = 0.0

    # 预先解析每个片段的纯 MP3 帧
    parsed_map: dict[tuple[str, str], tuple[bytes, Mp3Format | None, float]] = {}
    for req, raw_bytes in audio_map.items():
        frames, fmt, dur = extract_mp3_frames(raw_bytes)
        parsed_map[req] = (frames, fmt, dur)
        if base_fmt is None and fmt is not None:
            base_fmt = fmt

    if base_fmt is None:
        base_fmt = _default_edge_tts_format()

    # 开头预留 0.4 秒轻微缓冲，避免蓝牙耳机吞掉第一个词的首音节
    lead_silence, lead_dur = generate_silence_mp3(base_fmt, 0.4)
    out_chunks.append(lead_silence)
    total_duration += lead_dur

    repeat_gap_bytes, repeat_gap_dur = generate_silence_mp3(base_fmt, 0.55)
    after_en_bytes, after_en_dur = generate_silence_mp3(base_fmt, pause_after_en)
    after_zh_bytes, after_zh_dur = generate_silence_mp3(base_fmt, pause_after_zh)
    after_ex_bytes, after_ex_dur = generate_silence_mp3(base_fmt, pause_after_example)

    for plan in word_plans:
        # 1. 英文朗读 N 遍
        if plan["en_req"] and plan["en_req"] in parsed_map:
            en_frames, _, en_dur = parsed_map[plan["en_req"]]
            for rep in range(en_repeat):
                out_chunks.append(en_frames)
                total_duration += en_dur
                if rep < en_repeat - 1 and repeat_gap_bytes:
                    out_chunks.append(repeat_gap_bytes)
                    total_duration += repeat_gap_dur
            if after_en_bytes:
                out_chunks.append(after_en_bytes)
                total_duration += after_en_dur

        # 2. 中文界面意思朗读 1 遍
        if plan["zh_req"] and plan["zh_req"] in parsed_map:
            zh_frames, _, zh_dur = parsed_map[plan["zh_req"]]
            out_chunks.append(zh_frames)
            total_duration += zh_dur
            if after_zh_bytes:
                out_chunks.append(after_zh_bytes)
                total_duration += after_zh_dur

        # 3. 英文例句（或中文延伸）朗读 1 遍
        if plan["ex_req"] and plan["ex_req"] in parsed_map:
            ex_frames, _, ex_dur = parsed_map[plan["ex_req"]]
            out_chunks.append(ex_frames)
            total_duration += ex_dur

        # 词与词之间的收尾停顿
        if after_ex_bytes:
            out_chunks.append(after_ex_bytes)
            total_duration += after_ex_dur

    AUDIO_EXPORTS_DIR.mkdir(parents=True, exist_ok=True)
    ts = datetime.now().strftime("%Y%m%d_%H%M%S")
    safe_scope = _safe_filename_part(scope_label)
    speed_tag = f"{speed}x"
    filename = f"磨耳朵_{ts}_{safe_scope}_{len(words)}词_{speed_tag}.mp3"
    output_path = AUDIO_EXPORTS_DIR / filename

    final_bytes = b"".join(out_chunks)
    output_path.write_bytes(final_bytes)
    return output_path, round(total_duration, 1), len(final_bytes)


def start_export_job(words: list[dict[str, Any]], options: dict[str, Any]) -> str:
    """启动后台异步 MP3 合成任务并返回 job_id。"""
    job_id = uuid.uuid4().hex[:12]
    with _jobs_lock:
        _export_jobs[job_id] = {
            "job_id": job_id,
            "status": "queued",
            "progress_pct": 0,
            "total_words": len(words),
            "completed_segments": 0,
            "total_segments": 0,
            "message": "任务已创建，准备开始合成...",
            "filename": "",
            "duration_sec": 0.0,
            "size_bytes": 0,
            "error": "",
            "created_at": time.time(),
        }

    def runner() -> None:
        try:
            output_path, duration_sec, size_bytes = asyncio.run(
                _build_listening_pack_async(job_id, words, options)
            )
            _set_job(
                job_id,
                status="done",
                progress_pct=100,
                filename=output_path.name,
                duration_sec=duration_sec,
                size_bytes=size_bytes,
                message=f"合成完成！共 {len(words)} 个词，时长约 {int(duration_sec // 60)} 分 {int(duration_sec % 60)} 秒。",
            )
        except Exception as exc:
            _set_job(
                job_id,
                status="error",
                progress_pct=0,
                error=str(exc),
                message=str(exc),
            )

    t = threading.Thread(target=runner, daemon=True)
    t.start()
    return job_id


# ---------------- 离线发音批量预缓存管理 ----------------

_precache_lock = threading.RLock()
_precache_state: dict[str, Any] = {
    "job_id": "",
    "status": "idle",  # idle | running | done | cancelled | error
    "voice": "en-US-JennyNeural",
    "speed": "1.0",
    "total": 0,
    "processed": 0,
    "downloaded": 0,
    "skipped": 0,
    "failed": 0,
    "failed_items": [],
    "current_label": "",
    "cancel_requested": False,
    "message": "",
    "started_at": 0.0,
    "finished_at": 0.0,
}


def build_precache_plan(
    words: list[dict[str, Any]],
    voice: str = "en-US-JennyNeural",
    speed: str = "1.0",
) -> tuple[list[dict[str, Any]], list[list[Path]]]:
    """
    构建离线发音预缓存清单（与 /api/tts/speak 缓存键 100% 对齐）：
    1. 英文单词/短语：prepare_word_for_tts(word)
    2. 生活延伸与超短例句中的英文句子：extract_example_for_tts -> lang=='en' -> prepare_word_for_tts(ex)
    返回：(去重后的待缓存条目列表, 每个词条对应的缓存文件路径列表)
    """
    resolved_voice = (voice or "").strip() or "en-US-JennyNeural"
    rate = RATE_OPTIONS.get(str(speed or "1.0"), "+0%")

    unique_items: list[dict[str, Any]] = []
    seen_texts: set[str] = set()
    word_cache_paths: list[list[Path]] = []

    for row in words:
        word_raw = str(row.get("单词/短语") or "").strip()
        example_raw = str(row.get("生活延伸与超短例句") or "").strip()
        paths_for_word: list[Path] = []

        word_speak = prepare_word_for_tts(word_raw)
        if word_speak:
            w_path = _cache_file_path(word_speak, resolved_voice, rate)
            paths_for_word.append(w_path)
            if word_speak not in seen_texts:
                seen_texts.add(word_speak)
                unique_items.append(
                    {
                        "text": word_speak,
                        "label": word_raw or word_speak,
                        "kind": "单词",
                        "cache_path": w_path,
                    }
                )

        ex_text, ex_lang = extract_example_for_tts(example_raw)
        if ex_lang == "en" and ex_text:
            ex_speak = prepare_word_for_tts(ex_text)
            if ex_speak:
                e_path = _cache_file_path(ex_speak, resolved_voice, rate)
                paths_for_word.append(e_path)
                if ex_speak not in seen_texts:
                    seen_texts.add(ex_speak)
                    unique_items.append(
                        {
                            "text": ex_speak,
                            "label": f"{word_raw}（例句）" if word_raw else ex_speak,
                            "kind": "例句",
                            "cache_path": e_path,
                        }
                    )

        word_cache_paths.append(paths_for_word)

    return unique_items, word_cache_paths


def get_tts_cache_coverage(
    words: list[dict[str, Any]],
    voice: str = "en-US-JennyNeural",
    speed: str = "1.0",
) -> dict[str, Any]:
    """统计当前词库在指定主播和语速下的本地离线发音缓存覆盖率。"""
    resolved_voice = (voice or "").strip() or "en-US-JennyNeural"
    resolved_speed = str(speed or "1.0")
    unique_items, word_cache_paths = build_precache_plan(words, resolved_voice, resolved_speed)

    cached_items = sum(1 for item in unique_items if _is_cached_audio_valid(item["cache_path"]))
    cached_words = sum(
        1 for paths in word_cache_paths if paths and all(_is_cached_audio_valid(p) for p in paths)
    )
    total_items = len(unique_items)
    total_words = len(words)

    return {
        "voice": resolved_voice,
        "speed": resolved_speed,
        "total_words": total_words,
        "cached_words": cached_words,
        "total_items": total_items,
        "cached_items": cached_items,
        "missing_items": max(0, total_items - cached_items),
    }


def _precache_snapshot() -> dict[str, Any]:
    with _precache_lock:
        snap = dict(_precache_state)
        snap["failed_items"] = list(_precache_state.get("failed_items") or [])
        total = snap["total"]
        snap["progress_pct"] = int(round(snap["processed"] * 100 / total)) if total > 0 else (
            100 if snap["status"] == "done" else 0
        )
        return snap


def get_precache_status(
    words: list[dict[str, Any]] | None = None,
    voice: str | None = None,
    speed: str = "1.0",
) -> dict[str, Any]:
    snap = _precache_snapshot()
    resolved_voice = (voice or "").strip() or snap.get("voice") or "en-US-JennyNeural"
    resolved_speed = str(speed or snap.get("speed") or "1.0")
    result: dict[str, Any] = {"job": snap}
    if words is not None:
        result["coverage"] = get_tts_cache_coverage(words, resolved_voice, resolved_speed)
    return result


def cancel_precache_job() -> dict[str, Any]:
    with _precache_lock:
        if _precache_state["status"] == "running":
            _precache_state["cancel_requested"] = True
            _precache_state["message"] = "正在取消预缓存任务..."
        return _precache_snapshot()


async def _run_precache_async(
    job_id: str,
    pending_items: list[dict[str, Any]],
    voice: str,
    rate: str,
) -> None:
    sem = asyncio.Semaphore(3)

    async def fetch_one(item: dict[str, Any]) -> None:
        with _precache_lock:
            if _precache_state["job_id"] != job_id or _precache_state["cancel_requested"]:
                return

        async with sem:
            with _precache_lock:
                if _precache_state["job_id"] != job_id or _precache_state["cancel_requested"]:
                    return
                _precache_state["current_label"] = item["label"]

            try:
                await _synthesize_edge_tts_async(item["text"], voice, rate)
                with _precache_lock:
                    if _precache_state["job_id"] == job_id:
                        _precache_state["downloaded"] += 1
                        _precache_state["processed"] += 1
            except Exception as exc:
                with _precache_lock:
                    if _precache_state["job_id"] == job_id:
                        _precache_state["failed"] += 1
                        _precache_state["processed"] += 1
                        _precache_state["failed_items"].append(
                            {
                                "label": item["label"],
                                "kind": item["kind"],
                                "error": str(exc),
                            }
                        )
            # 轻度节流，避免高频触发微软接口限流
            await asyncio.sleep(0.12)

    tasks = [asyncio.create_task(fetch_one(item)) for item in pending_items]
    if tasks:
        await asyncio.gather(*tasks)


def start_precache_job(
    words: list[dict[str, Any]],
    voice: str = "en-US-JennyNeural",
    speed: str = "1.0",
) -> tuple[bool, dict[str, Any]]:
    """启动单实例后台离线发音预缓存任务。若已有任务在跑则返回 (False, 当前状态)。"""
    resolved_voice = (voice or "").strip() or "en-US-JennyNeural"
    resolved_speed = str(speed or "1.0")
    rate = RATE_OPTIONS.get(resolved_speed, "+0%")

    with _precache_lock:
        if _precache_state["status"] == "running":
            return False, _precache_snapshot()

        unique_items, _ = build_precache_plan(words, resolved_voice, resolved_speed)
        pending_items: list[dict[str, Any]] = []
        skipped = 0
        for item in unique_items:
            if _is_cached_audio_valid(item["cache_path"]):
                skipped += 1
            else:
                pending_items.append(item)

        job_id = uuid.uuid4().hex[:12]
        now = time.time()
        _precache_state.update(
            {
                "job_id": job_id,
                "status": "running" if pending_items else "done",
                "voice": resolved_voice,
                "speed": resolved_speed,
                "total": len(unique_items),
                "processed": skipped,
                "downloaded": 0,
                "skipped": skipped,
                "failed": 0,
                "failed_items": [],
                "current_label": "",
                "cancel_requested": False,
                "message": (
                    "全部发音均已在本地缓存，无需重复下载。"
                    if not pending_items
                    else f"准备缓存 {len(pending_items)} 条未下载发音（已跳过 {skipped} 条）..."
                ),
                "started_at": now,
                "finished_at": now if not pending_items else 0.0,
            }
        )
        initial_snap = _precache_snapshot()

    if not pending_items:
        return True, initial_snap

    def runner() -> None:
        try:
            asyncio.run(_run_precache_async(job_id, pending_items, resolved_voice, rate))
            with _precache_lock:
                if _precache_state["job_id"] != job_id:
                    return
                cancelled = bool(_precache_state["cancel_requested"])
                _precache_state["status"] = "cancelled" if cancelled else "done"
                _precache_state["current_label"] = ""
                _precache_state["finished_at"] = time.time()
                dl = _precache_state["downloaded"]
                sk = _precache_state["skipped"]
                fl = _precache_state["failed"]
                if cancelled:
                    _precache_state["message"] = f"已取消预缓存：新下载 {dl} 条，已跳过 {sk} 条，失败 {fl} 条。"
                elif fl > 0:
                    _precache_state["message"] = f"预缓存完成：新下载 {dl} 条，已跳过 {sk} 条，失败 {fl} 条。"
                else:
                    _precache_state["message"] = f"预缓存完成：新下载 {dl} 条，已跳过 {sk} 条，全部发音已可离线秒读。"
        except Exception as exc:
            with _precache_lock:
                if _precache_state["job_id"] == job_id:
                    _precache_state["status"] = "error"
                    _precache_state["current_label"] = ""
                    _precache_state["finished_at"] = time.time()
                    _precache_state["message"] = f"预缓存异常中断：{exc}"

    threading.Thread(target=runner, daemon=True).start()
    return True, initial_snap
