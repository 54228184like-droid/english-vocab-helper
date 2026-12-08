"""
个人英语词汇学习小软件 - 本地 Flask 服务入口
功能：
- 提供静态单页界面与 REST API
- 启动时自动初始化 data/vocab.csv（首次写入 20 条初始词汇）与 audio_exports/
- 自动检测端口占用并顺延切换，自动打开系统默认浏览器
"""

from __future__ import annotations

import argparse
import zipfile
import csv
from uuid import UUID
import os
import socket
import subprocess
import sys
import threading
import time
import webbrowser
from datetime import datetime
from pathlib import Path

from flask import Flask, Response, jsonify, request, send_from_directory

from storage import (
    AUDIO_EXPORTS_DIR,
    ProgressError,
    list_review_history,
    export_backup,
    restore_backup,
    CSV_HEADERS,
    DEFAULT_PROMPT_TEMPLATE,
    PROMPT_TEMPLATE_PATH,
    add_word,
    delete_word,
    ensure_storage_initialized,
    export_csv_bytes,
    get_prompt_template,
    get_stats_and_categories,
    import_csv_text,
    list_vocab_with_progress,
    record_practice_result,
    reset_prompt_template,
    save_prompt_template,
    update_word,
    update_word_status,
)
from tts_engine import (
    EN_VOICES,
    ZH_VOICES,
    cancel_precache_job,
    delete_exported_audio,
    get_export_job,
    get_precache_status,
    list_exported_audio_files,
    prepare_word_for_tts,
    start_export_job,
    start_precache_job,
    synthesize_single_with_cache_info,
)

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"

app = Flask(__name__, static_folder=str(STATIC_DIR), static_url_path="/static")
app.config["JSON_AS_ASCII"] = False
app.config["MAX_CONTENT_LENGTH"] = 16 * 1024 * 1024  # 16MB 上传上限

ensure_storage_initialized()


@app.errorhandler(ProgressError)
def progress_error(exc):
    return jsonify(ok=False, message=str(exc)), 409


@app.route("/api/review-history")
def api_review_history():
    return jsonify(ok=True, records=list_review_history())


@app.route("/api/backup")
def api_backup():
    return Response(export_backup(), mimetype="application/zip", headers={
        "Content-Disposition": "attachment; filename=learn_english_backup.zip",
        "Cache-Control": "no-store",
    })


@app.route("/api/backup/restore", methods=["POST"])
def api_restore():
    upload = request.files.get("file")
    if upload is None:
        return jsonify(ok=False, message="请选择备份 ZIP。"), 400
    try:
        restore_backup(upload.read())
    except (ValueError, zipfile.BadZipFile, csv.Error, RuntimeError, NotImplementedError):
        return jsonify(ok=False, message="备份无效，未恢复数据。"), 400
    except OSError:
        return jsonify(ok=False, message="恢复写入失败，请检查磁盘或文件占用。"), 500
    return jsonify(ok=True, message="已恢复整本备份。")


@app.route("/")
def index() -> Response:
    return send_from_directory(str(STATIC_DIR), "index.html")


@app.route("/api/health")
def api_health():
    return jsonify({"ok": True, "status": "running"})


@app.route("/api/meta")
def api_meta():
    stats = get_stats_and_categories()
    return jsonify(
        {
            "ok": True,
            "stats": stats,
            "headers": CSV_HEADERS,
            "en_voices": EN_VOICES,
            "zh_voices": ZH_VOICES,
            "audio_dir": str(AUDIO_EXPORTS_DIR),
            "prompt_template": get_prompt_template(),
        }
    )


@app.route("/api/prompt-template", methods=["GET"])
def api_get_prompt_template():
    return jsonify(
        {
            "ok": True,
            "template": get_prompt_template(),
            "default_template": DEFAULT_PROMPT_TEMPLATE,
            "path": str(PROMPT_TEMPLATE_PATH),
        }
    )


@app.route("/api/prompt-template", methods=["POST"])
def api_save_prompt_template():
    payload = request.get_json(silent=True) or {}
    content = str(payload.get("template") or "")
    ok, msg, saved = save_prompt_template(content)
    if not ok:
        return jsonify({"ok": False, "message": msg}), 400
    return jsonify({"ok": True, "message": msg, "template": saved})


@app.route("/api/prompt-template/reset", methods=["POST"])
def api_reset_prompt_template():
    tpl = reset_prompt_template()
    return jsonify({"ok": True, "message": "已恢复为默认 AI 录词提示词模板。", "template": tpl})


@app.route("/api/vocab", methods=["GET"])
def api_list_vocab():
    items = list_vocab_with_progress()
    stats = get_stats_and_categories()
    return jsonify({"ok": True, "items": items, "stats": stats})


@app.route("/api/vocab", methods=["POST"])
def api_add_vocab():
    payload = request.get_json(silent=True) or {}
    ok, msg, row = add_word(payload)
    if not ok:
        return jsonify({"ok": False, "message": msg}), 400
    return jsonify({"ok": True, "message": msg, "item": row, "stats": get_stats_and_categories()})


@app.route("/api/vocab/update", methods=["POST"])
def api_update_vocab():
    payload = request.get_json(silent=True) or {}
    original_key = str(payload.get("original_key") or "")
    data = payload.get("data") or {}
    ok, msg, row = update_word(original_key, data)
    if not ok:
        return jsonify({"ok": False, "message": msg}), 400
    return jsonify({"ok": True, "message": msg, "item": row, "stats": get_stats_and_categories()})


@app.route("/api/vocab/status", methods=["POST"])
def api_update_status():
    payload = request.get_json(silent=True) or {}
    word_key = str(payload.get("word_key") or "")
    new_status = str(payload.get("status") or "")
    ok, msg = update_word_status(word_key, new_status)
    if not ok:
        return jsonify({"ok": False, "message": msg}), 400
    return jsonify({"ok": True, "message": msg, "stats": get_stats_and_categories()})


@app.route("/api/vocab/delete", methods=["POST"])
def api_delete_vocab():
    payload = request.get_json(silent=True) or {}
    word_key = str(payload.get("word_key") or "")
    ok, msg = delete_word(word_key)
    if not ok:
        return jsonify({"ok": False, "message": msg}), 400
    return jsonify({"ok": True, "message": msg, "stats": get_stats_and_categories()})


@app.route("/api/practice/record", methods=["POST"])
def api_practice_record():
    payload = request.get_json(silent=True) or {}
    word_key = str(payload.get("word_key") or "")
    is_correct = bool(payload.get("is_correct", False))
    mode = str(payload.get("mode") or "flashcard")
    new_status = payload.get("new_status")
    attempt_id = payload.get("attempt_id")
    if attempt_id is not None:
        try:
            attempt_id = str(UUID(attempt_id))
        except (ValueError, TypeError, AttributeError):
            return jsonify(ok=False, message="翻卡答题编号无效。"), 400
    if mode not in ("flashcard", "spelling", "quiz"):
        return jsonify(ok=False, message="练习模式无效。"), 400
    ok, msg, detail = record_practice_result(word_key, is_correct, mode, new_status, attempt_id)
    if not ok:
        return jsonify({"ok": False, "message": msg}), 400
    return jsonify(
        {
            "ok": True,
            "message": msg,
            "detail": detail,
            "stats": get_stats_and_categories(),
        }
    )


@app.route("/api/vocab/import", methods=["POST"])
def api_import_vocab():
    duplicate_mode = "skip"
    csv_text = ""

    if request.content_type and "multipart/form-data" in request.content_type:
        preview = request.form.get("preview") == "1"
        token = request.form.get("token")
        duplicate_mode = request.form.get("duplicate_mode", "skip")
        file_obj = request.files.get("file")
        if file_obj is None:
            return jsonify({"ok": False, "message": "请选择一个 .csv 文件。"}), 400
        raw_bytes = file_obj.read()
        for enc in ("utf-8-sig", "utf-8", "gb18030"):
            try:
                csv_text = raw_bytes.decode(enc)
                break
            except UnicodeDecodeError:
                continue
        if not csv_text:
            csv_text = raw_bytes.decode("utf-8", errors="replace")
    else:
        payload = request.get_json(silent=True) or {}
        preview = payload.get("preview") is True
        token = payload.get("token")
        csv_text = str(payload.get("text") or "")
        duplicate_mode = str(payload.get("duplicate_mode") or "skip")

    if duplicate_mode not in ("skip", "overwrite"):
        duplicate_mode = "skip"

    result = import_csv_text(csv_text, duplicate_mode, preview, token)
    if result.get("ok") and not preview:
        result["stats"] = get_stats_and_categories()
    status_code = 200 if result.get("ok") else 400
    return jsonify(result), status_code


@app.route("/api/vocab/export", methods=["GET"])
def api_export_vocab():
    csv_bytes = export_csv_bytes()
    filename = f"英语词汇积累本_{datetime.now().strftime('%Y%m%d')}.csv"
    from urllib.parse import quote

    encoded_name = quote(filename)
    return Response(
        csv_bytes,
        mimetype="text/csv; charset=utf-8-sig",
        headers={
            "Content-Disposition": f"attachment; filename=vocab_backup.csv; filename*=UTF-8''{encoded_name}",
            "Cache-Control": "no-store",
        },
    )


@app.route("/api/tts/speak", methods=["GET"])
def api_tts_speak():
    text = str(request.args.get("text") or "").strip()
    lang = str(request.args.get("lang") or "en")
    voice = str(request.args.get("voice") or "").strip() or None
    speed = str(request.args.get("speed") or "1.0")

    if not text:
        return jsonify({"ok": False, "message": "朗读文本不能为空。"}), 400

    speak_text = prepare_word_for_tts(text) if lang == "en" else text
    try:
        audio_bytes, cache_hit = synthesize_single_with_cache_info(
            speak_text, lang=lang, voice=voice, speed=speed
        )
        return Response(
            audio_bytes,
            mimetype="audio/mpeg",
            headers={
                "Cache-Control": "public, max-age=86400",
                "X-TTS-Cache": "HIT" if cache_hit else "MISS",
            },
        )
    except Exception as exc:
        return jsonify({"ok": False, "message": str(exc)}), 503


@app.route("/api/tts/precache", methods=["POST"])
def api_tts_precache_start():
    payload = request.get_json(silent=True) or {}
    voice = str(payload.get("voice") or "en-US-JennyNeural").strip() or "en-US-JennyNeural"
    speed = str(payload.get("speed") or "1.0").strip() or "1.0"
    words = list_vocab_with_progress()
    started, job = start_precache_job(words, voice=voice, speed=speed)
    status_info = get_precache_status(words, voice=voice, speed=speed)
    if not started:
        return jsonify(
            {
                "ok": False,
                "message": "已有预缓存任务正在运行中，请等待完成或先取消。",
                "job": job,
                "coverage": status_info["coverage"],
            }
        ), 409
    return jsonify({"ok": True, "job": job, "coverage": status_info["coverage"]})


@app.route("/api/tts/precache/status", methods=["GET"])
def api_tts_precache_status():
    voice = str(request.args.get("voice") or "").strip() or None
    speed = str(request.args.get("speed") or "1.0").strip() or "1.0"
    words = list_vocab_with_progress()
    info = get_precache_status(words, voice=voice, speed=speed)
    return jsonify({"ok": True, "job": info["job"], "coverage": info["coverage"]})


@app.route("/api/tts/precache/cancel", methods=["POST"])
def api_tts_precache_cancel():
    job = cancel_precache_job()
    return jsonify({"ok": True, "job": job})


@app.route("/api/audio/export", methods=["POST"])
def api_audio_export():
    payload = request.get_json(silent=True) or {}
    status_filter = str(payload.get("status_filter") or "all")
    category_filter = str(payload.get("category_filter") or "all")

    all_words = list_vocab_with_progress()
    filtered = []
    word_keys = payload.get("word_keys")
    if word_keys is not None and (not isinstance(word_keys, list)
                                  or any(not isinstance(key, str) for key in word_keys)):
        return jsonify(ok=False, message="选词范围无效。"), 400
    selected = set(word_keys) if word_keys is not None else None
    for item in all_words:
        if selected is not None:
            if item["_key"] in selected:
                filtered.append(item)
            continue
        if status_filter == "review_and_consolidate":
            if item["掌握状态"] not in ("需重点复习", "待巩固"):
                continue
        elif status_filter != "all" and item["掌握状态"] != status_filter:
            continue

        if category_filter != "all" and item["分类分级"] != category_filter:
            continue

        filtered.append(item)

    if not filtered:
        return jsonify({"ok": False, "message": "当前筛选范围内没有可导出的词汇，请调整筛选条件。"}), 400

    scope_parts = []
    if selected is not None:
        scope_parts.append("场景选词")
    elif status_filter == "all":
        scope_parts.append("全部词汇")
    elif status_filter == "review_and_consolidate":
        scope_parts.append("未掌握词汇")
    else:
        scope_parts.append(status_filter)
    if category_filter != "all":
        scope_parts.append(category_filter.split("：")[-1])

    options = {
        "en_voice": payload.get("en_voice", "en-US-JennyNeural"),
        "zh_voice": payload.get("zh_voice", "zh-CN-XiaoxiaoNeural"),
        "speed": str(payload.get("speed", "1.0")),
        "en_repeat": payload.get("en_repeat", 2),
        "pause_after_en": payload.get("pause_after_en", 1.5),
        "include_zh": payload.get("include_zh", True),
        "pause_after_zh": payload.get("pause_after_zh", 1.0),
        "include_example": payload.get("include_example", True),
        "pause_after_example": payload.get("pause_after_example", 2.0),
        "scope_label": "_".join(scope_parts),
    }

    job_id = start_export_job(filtered, options)
    return jsonify({"ok": True, "job_id": job_id, "word_count": len(filtered)})


@app.route("/api/audio/status/<job_id>", methods=["GET"])
def api_audio_status(job_id: str):
    job = get_export_job(job_id)
    if not job:
        return jsonify({"ok": False, "message": "未找到该合成任务。"}), 404
    return jsonify({"ok": True, "job": job})


@app.route("/api/audio/files", methods=["GET"])
def api_audio_files():
    return jsonify(
        {
            "ok": True,
            "files": list_exported_audio_files(),
            "audio_dir": str(AUDIO_EXPORTS_DIR),
        }
    )


@app.route("/api/audio/files/<path:filename>", methods=["GET"])
def api_audio_serve_file(filename: str):
    safe_name = Path(filename).name
    if safe_name != filename or not safe_name.lower().endswith(".mp3"):
        return jsonify({"ok": False, "message": "非法文件名。"}), 400
    download = request.args.get("download") == "1"
    return send_from_directory(
        str(AUDIO_EXPORTS_DIR),
        safe_name,
        mimetype="audio/mpeg",
        as_attachment=download,
    )


@app.route("/api/audio/files/<path:filename>", methods=["DELETE"])
def api_audio_delete_file(filename: str):
    ok, msg = delete_exported_audio(filename)
    return jsonify({"ok": ok, "message": msg}), (200 if ok else 400)


@app.route("/api/audio/open-folder", methods=["POST"])
def api_open_audio_folder():
    AUDIO_EXPORTS_DIR.mkdir(parents=True, exist_ok=True)
    try:
        if sys.platform.startswith("win"):
            os.startfile(str(AUDIO_EXPORTS_DIR))  # type: ignore[attr-defined]
        elif sys.platform == "darwin":
            subprocess.Popen(["open", str(AUDIO_EXPORTS_DIR)])
        else:
            subprocess.Popen(["xdg-open", str(AUDIO_EXPORTS_DIR)])
        return jsonify({"ok": True, "message": "已打开音频导出文件夹。", "path": str(AUDIO_EXPORTS_DIR)})
    except Exception as exc:
        return jsonify({"ok": False, "message": f"无法自动打开文件夹，请手动前往：{AUDIO_EXPORTS_DIR}（{exc}）"}), 500


def find_available_port(preferred_port: int = 5000, max_tries: int = 30) -> tuple[int, bool]:
    """寻找可用本地端口。若首选端口被占用则自动顺延。"""
    for offset in range(max_tries):
        port = preferred_port + offset
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                s.bind(("127.0.0.1", port))
                return port, (offset > 0)
            except OSError:
                continue
    raise RuntimeError(f"端口 {preferred_port} 到 {preferred_port + max_tries - 1} 均被占用，请关闭占用程序后重试。")


def open_browser_when_ready(host: str, port: int) -> None:
    url = f"http://{host}:{port}"
    for _ in range(40):
        try:
            with socket.create_connection((host, port), timeout=0.3):
                webbrowser.open(url)
                return
        except OSError:
            time.sleep(0.15)


def main() -> None:
    parser = argparse.ArgumentParser(description="个人英语词汇学习小软件")
    parser.add_argument("--port", type=int, default=5000, help="首选端口（默认 5000）")
    parser.add_argument("--no-browser", action="store_true", help="启动时不自动打开浏览器")
    args = parser.parse_args()

    ensure_storage_initialized()

    try:
        port, switched = find_available_port(args.port)
    except RuntimeError as exc:
        print(f"\n[错误] {exc}")
        sys.exit(1)

    url = f"http://127.0.0.1:{port}"
    print("=" * 56)
    print("  英语词汇积累本 · 本地学习助手 已启动")
    print("=" * 56)
    if switched:
        print(f"  [提示] 默认端口 {args.port} 已被占用，已自动切换至 {port} 端口。")
    print(f"  访问地址：{url}")
    print(f"  词库位置：{BASE_DIR / 'data' / 'vocab.csv'}")
    print(f"  音频目录：{AUDIO_EXPORTS_DIR}")
    print("  提示：关闭此黑色窗口即可退出软件。")
    print("=" * 56)

    if not args.no_browser:
        threading.Thread(target=open_browser_when_ready, args=("127.0.0.1", port), daemon=True).start()

    # 关闭 Flask/Werkzeug 默认冗长日志，保持黑框干净友好
    import logging

    logging.getLogger("werkzeug").setLevel(logging.WARNING)
    app.run(host="127.0.0.1", port=port, debug=False, use_reloader=False, threaded=True)


if __name__ == "__main__":
    main()
