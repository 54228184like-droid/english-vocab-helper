"""
词库与刷题进度存储模块
- 词库主文件：data/vocab.csv（固定 9 列，utf-8-sig 编码，完全兼容 Excel / Google Sheets，且向下兼容旧 8 列导入）
- 刷题记录：data/progress.json（记录答对/答错次数、上次复习时间，不破坏 CSV 格式）
"""

from __future__ import annotations

import csv
import io
import json
import os
import re
import threading
from datetime import datetime
from pathlib import Path
from typing import Any

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
VOCAB_CSV_PATH = DATA_DIR / "vocab.csv"
PROGRESS_JSON_PATH = DATA_DIR / "progress.json"
PROMPT_TEMPLATE_PATH = DATA_DIR / "prompt_template.txt"
TTS_CACHE_DIR = DATA_DIR / "tts_cache"
AUDIO_EXPORTS_DIR = BASE_DIR / "audio_exports"

DEFAULT_PROMPT_TEMPLATE = """你现在是我的零基础英语学习助手。接下来我会发给你我从软件界面、视频或笔记里记录的新单词、短语或句子（可能是照片或文字）。请你帮我整理成可直接导入我本地背词软件的 CSV 格式：

1. 如果我抄的单词有拼写错误，请在代码块**上方**先简短提醒我纠正。
2. 按以下 9 列整理，必须严格按顺序用英文逗号 `,` 分隔（字段内容里面如果要停顿或列举，请使用中文顿号、分号 `；` 或中文逗号 `，`，不要在字段内容里出现英文半角逗号）：
   `记录日期,单词/短语,分类分级,音标与拆音,界面意思,生活延伸与超短例句,掌握状态,易错点与备注,词形变化与常见搭配`
3. 各列填写要求：
   - 记录日期：统一填 `{{TODAY}}`
   - 分类分级：只能从 `第一档：日常高频`、`第二档：软件功能`、`第三档：句子生词` 三者中选一个
   - 音标与拆音：给美式音标 + 好上口的英文重音拆音（如 `/ˈlaɪ.brer.i/（LYE-bre-ree）`）
   - 界面意思（常见释义）：列出该词所有常见实用的中文意思（涵盖日常生活和软件/电脑场景，用中文分号 `；` 分隔，如 `图书馆；资料库；素材库`、`推；推动；推送上传`）
   - 生活延伸与超短例句：配 1 句 5~8 个词的简单日常英文例句并附中文翻译
   - 掌握状态：新词统一填 `待巩固`
   - 易错点与备注：拼写提醒、常见搭配、反义词或易混淆词辨析
   - 词形变化与常见搭配：名词写出单复数，动词写出原形/过去式/进行时（ing），形容词或短语写词根原形/反义词，并附 1~2 个带中文翻译的常见实用短语，内部用中文分号 `；` 分隔，不要出现英文半角逗号（如 `过去式: allowed；进行时: allowing；常见搭配: allow access（允许访问）`）
4. 请将所有数据行放在**同一个纯文本代码块**里输出（无需输出表头行），方便我一键复制粘贴进软件。
5. 代码块下方，顺便用这批新词里的高频词，帮我写 3~4 句超简单的日常串读短句（附中文对照）。

以下是本次要整理的内容："""

CSV_HEADERS = [
    "记录日期",
    "单词/短语",
    "分类分级",
    "音标与拆音",
    "界面意思",
    "生活延伸与超短例句",
    "掌握状态",
    "易错点与备注",
    "词形变化与常见搭配",
]

DEFAULT_CATEGORIES = [
    "第一档：日常高频",
    "第二档：软件功能",
    "第三档：句子生词",
]

VALID_STATUSES = [
    "已掌握",
    "需重点复习",
    "待巩固",
]

INITIAL_VOCAB_ROWS: list[dict[str, str]] = [
    {
        "记录日期": "2026-12-06",
        "单词/短语": "New chat / chat",
        "分类分级": "第一档：日常高频",
        "音标与拆音": "/tʃæt/（单音节；类似“查特”）",
        "界面意思": "新建对话 / 聊天",
        "生活延伸与超短例句": "Let's have a quick chat.（咱们简单聊两句。）",
        "掌握状态": "已掌握",
        "易错点与备注": "两轮小测均答对",
    },
    {
        "记录日期": "2026-12-06",
        "单词/短语": "Library",
        "分类分级": "第一档：日常高频",
        "音标与拆音": "/ˈlaɪ.brer.i/（LYE-bre-ree）",
        "界面意思": "资料库 / 素材库",
        "生活延伸与超短例句": "I go to the library.（我去图书馆。）",
        "掌握状态": "已掌握",
        "易错点与备注": "小测答对",
    },
    {
        "记录日期": "2026-12-06",
        "单词/短语": "Images",
        "分类分级": "第一档：日常高频",
        "音标与拆音": "/ˈɪm.ɪ.dʒɪz/（IM-ij-iz）",
        "界面意思": "图片（复数）",
        "生活延伸与超短例句": "Send me the images.（把图片发给我。）",
        "掌握状态": "已掌握",
        "易错点与备注": "末尾 s 表示复数",
    },
    {
        "记录日期": "2026-12-06",
        "单词/短语": "Videos",
        "分类分级": "第一档：日常高频",
        "音标与拆音": "/ˈvɪd.i.oʊz/（VID-ee-ohz）",
        "界面意思": "视频（复数）",
        "生活延伸与超短例句": "I watch videos every day.（我每天看视频。）",
        "掌握状态": "已掌握",
        "易错点与备注": "末尾 s 表示复数",
    },
    {
        "记录日期": "2026-12-06",
        "单词/短语": "Search chats",
        "分类分级": "第一档：日常高频",
        "音标与拆音": "search /sɜːrtʃ/（卷舌；类似“瑟奇”）",
        "界面意思": "搜索历史对话",
        "生活延伸与超短例句": "Search for the key.（找找钥匙。）",
        "掌握状态": "已掌握",
        "易错点与备注": "小测答对",
    },
    {
        "记录日期": "2026-12-06",
        "单词/短语": "Share screen",
        "分类分级": "第一档：日常高频",
        "音标与拆音": "share /ʃer/；screen /skriːn/",
        "界面意思": "共享屏幕",
        "生活延伸与超短例句": "Let's share the food.（咱们分着吃这顿饭。）",
        "掌握状态": "已掌握",
        "易错点与备注": "share=分享；screen=屏幕",
    },
    {
        "记录日期": "2026-12-06",
        "单词/短语": "Task",
        "分类分级": "第一档：日常高频",
        "音标与拆音": "/tæsk/（单音节）",
        "界面意思": "任务",
        "生活延伸与超短例句": "Finish this task first.（先完成这个任务。）",
        "掌握状态": "已掌握",
        "易错点与备注": "小测答对",
    },
    {
        "记录日期": "2026-12-06",
        "单词/短语": "Daily",
        "分类分级": "第一档：日常高频",
        "音标与拆音": "/ˈdeɪ.li/（DAY-lee）",
        "界面意思": "每日的（Daily brief 每日简报）",
        "生活延伸与超短例句": "I check my daily brief every morning.（我每天早上看每日简报。）",
        "掌握状态": "已掌握",
        "易错点与备注": "注意拼写是 Daily 不是 Deily",
    },
    {
        "记录日期": "2026-12-06",
        "单词/短语": "brief",
        "分类分级": "第一档：日常高频",
        "音标与拆音": "/briːf/",
        "界面意思": "简报 / 简短的",
        "生活延伸与超短例句": "Keep it brief.（长话短说。）",
        "掌握状态": "需重点复习",
        "易错点与备注": "易与 temporary（临时的）混淆",
    },
    {
        "记录日期": "2026-12-06",
        "单词/短语": "Notebooks / New notebook",
        "分类分级": "第一档：日常高频",
        "音标与拆音": "/ˈnoʊt.bʊk/（NOHT-book）",
        "界面意思": "笔记本 / 新建笔记本",
        "生活延伸与超短例句": "Open my notebook.（打开我的笔记本。）",
        "掌握状态": "需重点复习",
        "易错点与备注": "note + book = notebook；别写成 notebok 或 nootbook",
    },
    {
        "记录日期": "2026-12-06",
        "单词/短语": "Scheduled",
        "分类分级": "第二档：软件功能",
        "音标与拆音": "/ˈskedʒ.uːld/（SKEJ-oold）",
        "界面意思": "已排期的 / 定时任务",
        "生活延伸与超短例句": "原形 schedule 表示日程表。",
        "掌握状态": "需重点复习",
        "易错点与备注": "易与 Customized（自定义的）混淆",
    },
    {
        "记录日期": "2026-12-06",
        "单词/短语": "Customize",
        "分类分级": "第二档：软件功能",
        "音标与拆音": "/ˈkʌs.tə.maɪz/（KUS-tuh-mize）",
        "界面意思": "自定义",
        "生活延伸与超短例句": "按个人喜好调整软件设置。",
        "掌握状态": "已掌握",
        "易错点与备注": "小测答对",
    },
    {
        "记录日期": "2026-12-06",
        "单词/短语": "Labs",
        "分类分级": "第二档：软件功能",
        "音标与拆音": "/læbz/",
        "界面意思": "实验室（测试中的新功能）",
        "生活延伸与超短例句": "laboratory 的缩写。",
        "掌握状态": "待巩固",
        "易错点与备注": "软件功能词；混眼熟即可",
    },
    {
        "记录日期": "2026-12-06",
        "单词/短语": "Close sidebar",
        "分类分级": "第二档：软件功能",
        "音标与拆音": "/kloʊz ˈsaɪd.bɑːr/",
        "界面意思": "关闭侧边栏",
        "生活延伸与超短例句": "反义词 Open sidebar（打开侧边栏）。",
        "掌握状态": "已掌握",
        "易错点与备注": "side=侧面；bar=长条",
    },
    {
        "记录日期": "2026-12-06",
        "单词/短语": "Turn on temporary chat",
        "分类分级": "第二档：软件功能",
        "音标与拆音": "temporary /ˈtem.pə.rer.i/（TEM-puh-re-ree）",
        "界面意思": "开启临时对话",
        "生活延伸与超短例句": "turn on=打开开关（反义词 turn off）；temporary=临时的。",
        "掌握状态": "已掌握",
        "易错点与备注": "注意与 brief（简短的）区分",
    },
    {
        "记录日期": "2026-12-06",
        "单词/短语": "Neon",
        "分类分级": "第二档：软件功能",
        "音标与拆音": "/ˈniː.ɒn/（NEE-on）",
        "界面意思": "霓虹（界面版本或主题名）",
        "生活延伸与超短例句": "霓虹灯 / 霓虹色。",
        "掌握状态": "待巩固",
        "易错点与备注": "混眼熟即可",
    },
    {
        "记录日期": "2026-12-06",
        "单词/短语": "predict",
        "分类分级": "第三档：句子生词",
        "音标与拆音": "/prɪˈdɪkt/（pri-DIKT）",
        "界面意思": "预测",
        "生活延伸与超短例句": "Predict my next 5 searches.（预测我接下来的 5 次搜索。）",
        "掌握状态": "需重点复习",
        "易错点与备注": "易与 search（搜索）混淆",
    },
    {
        "记录日期": "2026-12-06",
        "单词/短语": "Kryptonite",
        "分类分级": "第三档：句子生词",
        "音标与拆音": "/ˈkrɪp.tə.naɪt/（KRIP-tuh-nite）",
        "界面意思": "致命弱点 / 死穴",
        "生活延伸与超短例句": "Tell me my Kryptonite.（告诉我我的死穴。）",
        "掌握状态": "待巩固",
        "易错点与备注": "原指超人最怕的氪石",
    },
    {
        "记录日期": "2026-12-06",
        "单词/短语": "sketch",
        "分类分级": "第三档：句子生词",
        "音标与拆音": "/sketʃ/",
        "界面意思": "画草图",
        "生活延伸与超短例句": "Sketch a logo.（画一个标志草图。）",
        "掌握状态": "待巩固",
        "易错点与备注": "常见搭配 sketch a logo",
    },
    {
        "记录日期": "2026-12-06",
        "单词/短语": "capture",
        "分类分级": "第三档：句子生词",
        "音标与拆音": "/ˈkæp.tʃər/（KAP-chur）",
        "界面意思": "捕捉 / 抓住",
        "生活延伸与超短例句": "Sketch a logo that captures my style.（画一个抓住我风格的标志草图。）",
        "掌握状态": "待巩固",
        "易错点与备注": "常用块 capture my style",
    },
]

_lock = threading.RLock()


def today_str() -> str:
    return datetime.now().strftime("%Y-%m-%d")


def now_str() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def normalize_word_key(word: str) -> str:
    return " ".join((word or "").strip().lower().split())


def ensure_storage_initialized() -> None:
    """确保数据目录、音频导出目录和初始词库文件存在。"""
    with _lock:
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        TTS_CACHE_DIR.mkdir(parents=True, exist_ok=True)
        AUDIO_EXPORTS_DIR.mkdir(parents=True, exist_ok=True)

        if not VOCAB_CSV_PATH.exists():
            _write_vocab_rows_unlocked(INITIAL_VOCAB_ROWS)

        if not PROGRESS_JSON_PATH.exists():
            _write_progress_unlocked({})

        if not PROMPT_TEMPLATE_PATH.exists():
            _write_prompt_template_unlocked(DEFAULT_PROMPT_TEMPLATE)


def _write_prompt_template_unlocked(content: str) -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    tmp_path = PROMPT_TEMPLATE_PATH.with_suffix(".txt.tmp")
    tmp_path.write_text(content, encoding="utf-8")
    os.replace(tmp_path, PROMPT_TEMPLATE_PATH)


def get_prompt_template() -> str:
    """读取本地保存的 AI 录词提示词模板，不存在则自动写入默认模板。"""
    with _lock:
        if not PROMPT_TEMPLATE_PATH.exists():
            _write_prompt_template_unlocked(DEFAULT_PROMPT_TEMPLATE)
            return DEFAULT_PROMPT_TEMPLATE
        try:
            text = PROMPT_TEMPLATE_PATH.read_text(encoding="utf-8")
            return text if text.strip() else DEFAULT_PROMPT_TEMPLATE
        except Exception:
            return DEFAULT_PROMPT_TEMPLATE


def save_prompt_template(content: str) -> tuple[bool, str, str]:
    """保存自定义 AI 录词提示词模板到本地 data/prompt_template.txt。"""
    cleaned = (content or "").replace("\r\n", "\n")
    if not cleaned.strip():
        return False, "提示词模板内容不能为空。", ""
    with _lock:
        _write_prompt_template_unlocked(cleaned)
        return True, "提示词模板已保存到 data/prompt_template.txt。", cleaned


def reset_prompt_template() -> str:
    """恢复默认 AI 录词提示词模板。"""
    with _lock:
        _write_prompt_template_unlocked(DEFAULT_PROMPT_TEMPLATE)
        return DEFAULT_PROMPT_TEMPLATE


def _sanitize_row(raw: dict[str, Any]) -> dict[str, str]:
    row: dict[str, str] = {}
    for col in CSV_HEADERS:
        val = raw.get(col, "")
        row[col] = str(val).strip() if val is not None else ""

    if not row["记录日期"]:
        row["记录日期"] = today_str()
    if not row["分类分级"]:
        row["分类分级"] = DEFAULT_CATEGORIES[0]
    if row["掌握状态"] not in VALID_STATUSES:
        row["掌握状态"] = "待巩固"
    return row


def _read_vocab_rows_unlocked() -> list[dict[str, str]]:
    if not VOCAB_CSV_PATH.exists():
        _write_vocab_rows_unlocked(INITIAL_VOCAB_ROWS)

    rows: list[dict[str, str]] = []
    # 兼容 utf-8-sig / utf-8 / gbk（防止用户用 Excel 另存后变成 GBK）
    text = None
    for encoding in ("utf-8-sig", "utf-8", "gb18030"):
        try:
            text = VOCAB_CSV_PATH.read_text(encoding=encoding)
            break
        except UnicodeDecodeError:
            continue
    if text is None:
        text = VOCAB_CSV_PATH.read_text(encoding="utf-8", errors="replace")

    reader = csv.DictReader(io.StringIO(text))
    if not reader.fieldnames:
        return []

    for r in reader:
        if not r:
            continue
        cleaned = _sanitize_row(r)
        if cleaned["单词/短语"]:
            rows.append(cleaned)
    return rows


def _write_vocab_rows_unlocked(rows: list[dict[str, str]]) -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    tmp_path = VOCAB_CSV_PATH.with_suffix(".csv.tmp")
    with tmp_path.open("w", encoding="utf-8-sig", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=CSV_HEADERS, extrasaction="ignore")
        writer.writeheader()
        for row in rows:
            writer.writerow(_sanitize_row(row))
    os.replace(tmp_path, VOCAB_CSV_PATH)


def _read_progress_unlocked() -> dict[str, dict[str, Any]]:
    if not PROGRESS_JSON_PATH.exists():
        return {}
    try:
        data = json.loads(PROGRESS_JSON_PATH.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _write_progress_unlocked(progress: dict[str, dict[str, Any]]) -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    tmp_path = PROGRESS_JSON_PATH.with_suffix(".json.tmp")
    tmp_path.write_text(
        json.dumps(progress, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    os.replace(tmp_path, PROGRESS_JSON_PATH)


def list_vocab_with_progress() -> list[dict[str, Any]]:
    """返回完整词库列表，每条附带 key 与刷题进度信息。"""
    with _lock:
        rows = _read_vocab_rows_unlocked()
        progress = _read_progress_unlocked()
        result: list[dict[str, Any]] = []
        for idx, row in enumerate(rows):
            key = normalize_word_key(row["单词/短语"])
            prog = progress.get(
                key,
                {
                    "correct_count": 0,
                    "wrong_count": 0,
                    "last_reviewed": "",
                    "last_mode": "",
                },
            )
            item = dict(row)
            item["_id"] = idx
            item["_key"] = key
            item["progress"] = {
                "correct_count": int(prog.get("correct_count", 0)),
                "wrong_count": int(prog.get("wrong_count", 0)),
                "last_reviewed": str(prog.get("last_reviewed", "")),
                "last_mode": str(prog.get("last_mode", "")),
            }
            result.append(item)
        return result


def get_stats_and_categories() -> dict[str, Any]:
    with _lock:
        rows = _read_vocab_rows_unlocked()
        total = len(rows)
        mastered = sum(1 for r in rows if r["掌握状态"] == "已掌握")
        review = sum(1 for r in rows if r["掌握状态"] == "需重点复习")
        consolidate = sum(1 for r in rows if r["掌握状态"] == "待巩固")
        rate = round((mastered / total) * 100, 1) if total > 0 else 0.0

        categories: list[str] = list(DEFAULT_CATEGORIES)
        for r in rows:
            cat = r["分类分级"].strip()
            if cat and cat not in categories:
                categories.append(cat)

        return {
            "total": total,
            "mastered": mastered,
            "review": review,
            "consolidate": consolidate,
            "mastery_rate": rate,
            "categories": categories,
            "statuses": list(VALID_STATUSES),
        }


def add_word(payload: dict[str, Any]) -> tuple[bool, str, dict[str, str] | None]:
    word = str(payload.get("单词/短语", "")).strip()
    if not word:
        return False, "“单词/短语”不能为空。", None

    new_row = _sanitize_row(payload)
    new_key = normalize_word_key(new_row["单词/短语"])

    with _lock:
        rows = _read_vocab_rows_unlocked()
        for r in rows:
            if normalize_word_key(r["单词/短语"]) == new_key:
                return False, f"词库中已存在“{r['单词/短语']}”，请直接编辑或更换写法。", None
        rows.append(new_row)
        _write_vocab_rows_unlocked(rows)
        return True, "添加成功。", new_row


def update_word(original_key: str, payload: dict[str, Any]) -> tuple[bool, str, dict[str, str] | None]:
    target_key = normalize_word_key(original_key)
    new_word = str(payload.get("单词/短语", "")).strip()
    if not new_word:
        return False, "“单词/短语”不能为空。", None

    new_row = _sanitize_row(payload)
    new_key = normalize_word_key(new_row["单词/短语"])

    with _lock:
        rows = _read_vocab_rows_unlocked()
        target_idx = -1
        for idx, r in enumerate(rows):
            k = normalize_word_key(r["单词/短语"])
            if k == target_key:
                target_idx = idx
            elif k == new_key:
                return False, f"词库中已存在另一个“{r['单词/短语']}”，无法重名保存。", None

        if target_idx == -1:
            return False, "未找到该单词，可能已被删除。", None

        rows[target_idx] = new_row
        _write_vocab_rows_unlocked(rows)

        # 若单词拼写发生变更，同步迁移 progress.json 记录
        if new_key != target_key:
            progress = _read_progress_unlocked()
            if target_key in progress:
                old_prog = progress.pop(target_key)
                old_prog["word"] = new_row["单词/短语"]
                progress[new_key] = old_prog
                _write_progress_unlocked(progress)

        return True, "保存成功。", new_row


def update_word_status(word_key: str, new_status: str) -> tuple[bool, str]:
    if new_status not in VALID_STATUSES:
        return False, f"不支持的掌握状态：{new_status}"
    target_key = normalize_word_key(word_key)

    with _lock:
        rows = _read_vocab_rows_unlocked()
        for r in rows:
            if normalize_word_key(r["单词/短语"]) == target_key:
                r["掌握状态"] = new_status
                _write_vocab_rows_unlocked(rows)
                return True, "状态已更新。"
        return False, "未找到对应单词。"


def delete_word(word_key: str) -> tuple[bool, str]:
    target_key = normalize_word_key(word_key)
    with _lock:
        rows = _read_vocab_rows_unlocked()
        new_rows = [r for r in rows if normalize_word_key(r["单词/短语"]) != target_key]
        if len(new_rows) == len(rows):
            return False, "未找到要删除的单词。"
        _write_vocab_rows_unlocked(new_rows)

        progress = _read_progress_unlocked()
        if target_key in progress:
            progress.pop(target_key, None)
            _write_progress_unlocked(progress)
        return True, "删除成功。"


def record_practice_result(
    word_key: str,
    is_correct: bool,
    mode: str,
    new_status: str | None = None,
) -> tuple[bool, str, dict[str, Any]]:
    """记录一次刷题结果，并按需更新单词掌握状态。"""
    target_key = normalize_word_key(word_key)
    with _lock:
        rows = _read_vocab_rows_unlocked()
        matched_row = None
        for r in rows:
            if normalize_word_key(r["单词/短语"]) == target_key:
                matched_row = r
                break

        if matched_row is None:
            return False, "未找到该单词。", {}

        if new_status in VALID_STATUSES and matched_row["掌握状态"] != new_status:
            matched_row["掌握状态"] = new_status
            _write_vocab_rows_unlocked(rows)

        progress = _read_progress_unlocked()
        entry = progress.get(
            target_key,
            {
                "word": matched_row["单词/短语"],
                "correct_count": 0,
                "wrong_count": 0,
                "last_reviewed": "",
                "last_mode": "",
            },
        )
        entry["word"] = matched_row["单词/短语"]
        if is_correct:
            entry["correct_count"] = int(entry.get("correct_count", 0)) + 1
        else:
            entry["wrong_count"] = int(entry.get("wrong_count", 0)) + 1
        entry["last_reviewed"] = now_str()
        entry["last_mode"] = mode
        progress[target_key] = entry
        _write_progress_unlocked(progress)

        return True, "已记录刷题结果。", {
            "status": matched_row["掌握状态"],
            "progress": entry,
        }


def _strip_markdown_fences_and_blanks(text: str) -> str:
    """去除 Markdown 代码块围栏行（如 ```csv、```）及首尾空行，保留标准 CSV 多行结构。"""
    lines = (text or "").lstrip("\ufeff").replace("\r\n", "\n").replace("\r", "\n").splitlines()
    kept: list[str] = []
    for line in lines:
        stripped = line.strip()
        if not stripped:
            continue
        # 跳过 ``` / ```csv / ```text / ```plaintext 等 Markdown 代码块标记行
        if re.match(r"^```[a-zA-Z0-9_+-]*\s*$", stripped):
            continue
        kept.append(line)
    return "\n".join(kept)


CSV_HEADER_ALIASES = {
    "常见释义": "界面意思",
    "中文释义": "界面意思",
    "界面意思（常见释义）": "界面意思",
    "词形变化": "词形变化与常见搭配",
    "常见搭配": "词形变化与常见搭配",
}


def _canonical_header(name: str) -> str:
    cleaned = (name or "").strip().lstrip("\ufeff")
    return CSV_HEADER_ALIASES.get(cleaned, cleaned)


def _is_header_row(cols: list[str]) -> bool:
    cleaned = [_canonical_header(c) for c in cols]
    matched = sum(1 for c in cleaned if c in CSV_HEADERS)
    return matched >= 2 or ("单词/短语" in cleaned and ("记录日期" in cleaned or "界面意思" in cleaned))


def _detect_delimiter(text: str) -> str:
    """自动识别逗号 CSV 还是制表符 TSV（兼容直接从 Excel/Google Sheets 复制粘贴）。"""
    lines = [ln for ln in text.splitlines() if ln.strip()]
    if not lines:
        return ","
    sample = lines[:5]
    tab_count = sum(ln.count("\t") for ln in sample)
    comma_count = sum(ln.count(",") for ln in sample)
    if tab_count >= len(sample) and tab_count > comma_count:
        return "\t"
    return ","


def import_csv_text(text: str, duplicate_mode: str = "skip") -> dict[str, Any]:
    """
    导入 CSV（或 TSV）文本。
    - 自动忽略 Markdown 代码块标记（```csv / ```）、空行以及自带的表头行
    - 兼容带双引号的 CSV 字段（允许逗号后带空格及引号内含逗号）
    - 按“单词/短语”去重（不区分大小写）
    - duplicate_mode: 'skip'（跳过已存在）或 'overwrite'（覆盖已存在）
    """
    cleaned_text = _strip_markdown_fences_and_blanks(text)
    if not cleaned_text:
        return {
            "ok": False,
            "message": "导入内容为空，请粘贴 CSV 文本或选择文件。",
            "added": 0,
            "overwritten": 0,
            "skipped": 0,
            "invalid": 0,
        }

    delimiter = _detect_delimiter(cleaned_text)
    reader = csv.reader(
        io.StringIO(cleaned_text),
        delimiter=delimiter,
        quotechar='"',
        skipinitialspace=True,
    )
    raw_lines = [row for row in reader if any(cell.strip() for cell in row)]
    if not raw_lines:
        return {
            "ok": False,
            "message": "未解析到有效数据行。",
            "added": 0,
            "overwritten": 0,
            "skipped": 0,
            "invalid": 0,
        }

    # 检查第一行是否为表头
    first_row = [c.strip().lstrip("\ufeff") for c in raw_lines[0]]
    has_header = False
    header_map: dict[int, str] = {}

    if _is_header_row(first_row):
        has_header = True
        for idx, col_name in enumerate(first_row):
            canon = _canonical_header(col_name)
            if canon in CSV_HEADERS:
                header_map[idx] = canon

    data_lines = raw_lines[1:] if has_header else raw_lines

    parsed_rows: list[dict[str, str]] = []
    invalid_count = 0

    for cols in data_lines:
        # 跳过混在中间的重复表头行
        if _is_header_row(cols):
            continue

        row_dict: dict[str, str] = {}
        if has_header and header_map:
            for idx, col_name in header_map.items():
                row_dict[col_name] = cols[idx].strip() if idx < len(cols) else ""
        else:
            # 无表头：按固定 9 列顺序解析（兼容旧 8 列，缺省第 9 列自动补空字符串）
            for idx, col_name in enumerate(CSV_HEADERS):
                row_dict[col_name] = cols[idx].strip() if idx < len(cols) else ""

        if not row_dict.get("单词/短语", "").strip():
            invalid_count += 1
            continue

        parsed_rows.append(_sanitize_row(row_dict))

    if not parsed_rows:
        return {
            "ok": False,
            "message": "没有找到包含“单词/短语”的有效行，请检查格式是否符合 8 列或 9 列要求。",
            "added": 0,
            "overwritten": 0,
            "skipped": 0,
            "invalid": invalid_count,
        }

    added = 0
    overwritten = 0
    skipped = 0

    with _lock:
        existing_rows = _read_vocab_rows_unlocked()
        index_by_key = {
            normalize_word_key(r["单词/短语"]): idx
            for idx, r in enumerate(existing_rows)
        }

        for item in parsed_rows:
            key = normalize_word_key(item["单词/短语"])
            if key in index_by_key:
                if duplicate_mode == "overwrite":
                    existing_rows[index_by_key[key]] = item
                    overwritten += 1
                else:
                    skipped += 1
            else:
                index_by_key[key] = len(existing_rows)
                existing_rows.append(item)
                added += 1

        _write_vocab_rows_unlocked(existing_rows)

    summary_parts = [f"新增 {added} 条"]
    if overwritten:
        summary_parts.append(f"覆盖 {overwritten} 条")
    if skipped:
        summary_parts.append(f"跳过重复 {skipped} 条")
    if invalid_count:
        summary_parts.append(f"忽略无效行 {invalid_count} 条")

    return {
        "ok": True,
        "message": "导入完成：" + "，".join(summary_parts) + "。",
        "added": added,
        "overwritten": overwritten,
        "skipped": skipped,
        "invalid": invalid_count,
    }


def export_csv_bytes() -> bytes:
    """导出 utf-8-sig 编码的完整词库 CSV 字节流。"""
    with _lock:
        rows = _read_vocab_rows_unlocked()
        buf = io.StringIO()
        writer = csv.DictWriter(buf, fieldnames=CSV_HEADERS, extrasaction="ignore")
        writer.writeheader()
        for row in rows:
            writer.writerow(_sanitize_row(row))
        return buf.getvalue().encode("utf-8-sig")
