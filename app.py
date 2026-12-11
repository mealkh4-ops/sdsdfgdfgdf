import os
import re
import time
import threading
import requests
import tempfile
from datetime import datetime, timezone, timedelta
from concurrent.futures import ThreadPoolExecutor

import jdatetime
from zoneinfo import ZoneInfo
from flask import Flask
from persian_text_guard import ProfanityFilter, WordList


# ============================================================
# Configuration
# ============================================================

BOT_TOKEN = os.environ.get("BOT_TOKEN", "").strip()
ADMIN_ID = int(os.environ.get("ADMIN_ID", "0") or 0)

API_BASE = f"https://api.splus.ir/bot{BOT_TOKEN}"

FASTSAVER_API_KEY = os.environ.get("FASTSAVER_API_KEY", "").strip()
FASTSAVER_ENDPOINT = "https://api.fastsaver.io/v1/fetch"

FREE_LIMIT = 20
TEHRAN = ZoneInfo("Asia/Tehran")

MAX_ACTIVITY_LOGS = 5000
MAX_MESSAGE_LOGS = 5000
MAX_BROADCAST_LOGS = 5000
MAX_REPORT_CHARS = 3500

app = Flask(__name__)
profanity_filter = ProfanityFilter(WordList.persian_default())


# ============================================================
# HTTP sessions
# ============================================================

_session = requests.Session()
_session.headers.update({"Connection": "keep-alive"})

_media_session = requests.Session()
_media_session.headers.update({"Connection": "keep-alive"})


# ============================================================
# Keyboards & buttons (defined before any function that uses them)
# ============================================================

BTN_PRICES = "💰 نرخ دلار و طلا"
BTN_CREATOR = "👨‍💻 اطلاعات سازنده"
BTN_BACK = "🔙 بازگشت به منو"

MAIN_MENU = {
    "keyboard": [
        [{"text": BTN_PRICES}],
        [{"text": BTN_CREATOR}],
    ],
    "resize_keyboard": True,
    "one_time_keyboard": False,
}

BACK_MENU = {
    "keyboard": [[{"text": BTN_BACK}]],
    "resize_keyboard": True,
    "one_time_keyboard": False,
}


# ============================================================
# In-memory storage (NO DATABASE)
# ============================================================

_memory_lock = threading.RLock()

USERS = {}
DAILY_LIMITS = {}
USER_ACTIVITY = []
MESSAGES_LOG = []
ADMIN_BROADCASTS = []


def save_user(chat_id, first_name, username):
    chat_id = int(chat_id)

    with _memory_lock:
        is_new = chat_id not in USERS
        existing = USERS.get(chat_id, {})

        USERS[chat_id] = {
            "chat_id": chat_id,
            "first_name": (first_name or existing.get("first_name", "")),
            "username": (username or existing.get("username", "")),
            "is_blocked": existing.get("is_blocked", False),
        }

        return is_new


def is_user_blocked(chat_id):
    with _memory_lock:
        user = USERS.get(int(chat_id))
        return bool(user and user["is_blocked"])


def block_user(chat_id, blocked=True):
    with _memory_lock:
        user = USERS.get(int(chat_id))

        if not user:
            return False

        user["is_blocked"] = bool(blocked)
        return True


def get_all_users():
    with _memory_lock:
        return [
            dict(user)
            for user in sorted(
                USERS.values(),
                key=lambda item: item["chat_id"],
            )
        ]


# ============================================================
# Daily download quota: 20 per Tehran day
# ============================================================

def _today_tehran():
    return datetime.now(TEHRAN).date().isoformat()


def get_free_remaining(chat_id):
    today = _today_tehran()

    with _memory_lock:
        used = DAILY_LIMITS.get((int(chat_id), today), 0)
        return max(0, FREE_LIMIT - used)


def try_consume_daily(chat_id):
    chat_id = int(chat_id)
    today = _today_tehran()
    key = (chat_id, today)

    with _memory_lock:
        used = DAILY_LIMITS.get(key, 0)

        if used >= FREE_LIMIT:
            return False

        DAILY_LIMITS[key] = used + 1
        return True


def refund_daily_usage(chat_id):
    chat_id = int(chat_id)
    today = _today_tehran()
    key = (chat_id, today)

    with _memory_lock:
        used = DAILY_LIMITS.get(key, 0)

        if used > 0:
            DAILY_LIMITS[key] = used - 1


# ============================================================
# Activity and message logs
# ============================================================

def log_download(chat_id, url):
    record = {
        "chat_id": int(chat_id),
        "url": url or "",
        "action_time": datetime.now(timezone.utc).isoformat(),
    }

    with _memory_lock:
        USER_ACTIVITY.append(record)

        if len(USER_ACTIVITY) > MAX_ACTIVITY_LOGS:
            del USER_ACTIVITY[:-MAX_ACTIVITY_LOGS]


def log_message(chat_id, message_text):
    record = {
        "chat_id": int(chat_id),
        "message_text": (message_text or "")[:500],
        "sent_at": datetime.now(timezone.utc).isoformat(),
    }

    with _memory_lock:
        MESSAGES_LOG.append(record)

        if len(MESSAGES_LOG) > MAX_MESSAGE_LOGS:
            del MESSAGES_LOG[:-MAX_MESSAGE_LOGS]


# ============================================================
# Admin broadcast history
# ============================================================

def save_admin_broadcast(chat_id, message_id, kind):
    record = {
        "chat_id": int(chat_id),
        "message_id": int(message_id),
        "kind": kind,
        "sent_at": datetime.now(timezone.utc).isoformat(),
    }

    with _memory_lock:
        ADMIN_BROADCASTS.append(record)

        if len(ADMIN_BROADCASTS) > MAX_BROADCAST_LOGS:
            del ADMIN_BROADCASTS[:-MAX_BROADCAST_LOGS]


def get_admin_broadcasts(kind=None, chat_id=None):
    with _memory_lock:
        records = list(ADMIN_BROADCASTS)

    if kind is not None:
        records = [item for item in records if item["kind"] == kind]

    if chat_id is not None:
        records = [
            item for item in records
            if item["chat_id"] == int(chat_id)
        ]

    records.sort(key=lambda item: item["sent_at"], reverse=True)

    return [
        (item["chat_id"], item["message_id"], item["kind"])
        for item in records
    ]


def delete_admin_broadcasts(kind=None, chat_id=None):
    """
    Delete recorded broadcast messages via the API.
    Only successfully deleted (or already-gone) records are removed
    from memory; failures are kept so they can be retried.
    """
    targets = get_admin_broadcasts(kind=kind, chat_id=chat_id)

    deleted = 0
    failed = 0
    succeeded_keys = set()

    for target_chat_id, message_id, record_kind in targets:
        result = api(
            "deleteMessage",
            chat_id=target_chat_id,
            message_id=message_id,
        )

        if result.get("ok"):
            deleted += 1
            succeeded_keys.add((target_chat_id, message_id, record_kind))
        else:
            failed += 1

    with _memory_lock:
        ADMIN_BROADCASTS[:] = [
            item for item in ADMIN_BROADCASTS
            if (item["chat_id"], item["message_id"], item["kind"])
            not in succeeded_keys
        ]

    return deleted, failed


def broadcast_to_all(message_text):
    users = get_all_users()

    sent = 0
    failed = 0

    for user in users:
        chat_id = user["chat_id"]

        if user["is_blocked"]:
            continue

        result = send(chat_id, message_text)

        if result.get("ok"):
            message_id = result.get("result", {}).get("message_id")

            if message_id:
                try:
                    save_admin_broadcast(chat_id, message_id, "all")
                except Exception as exc:
                    print(f"[BROADCAST LOG FAIL] {exc}", flush=True)

            sent += 1
        else:
            failed += 1

        time.sleep(0.05)

    return sent, failed


def send_to_one(chat_id, message_text):
    result = send(chat_id, message_text)

    if result.get("ok"):
        message_id = result.get("result", {}).get("message_id")

        if message_id:
            save_admin_broadcast(chat_id, message_id, "single")

        return True

    return False


def factor_last_24h(chat_id):
    target_id = int(chat_id)
    since = datetime.now(timezone.utc) - timedelta(hours=24)

    with _memory_lock:
        downloads = [
            dict(item)
            for item in USER_ACTIVITY
            if item["chat_id"] == target_id
            and datetime.fromisoformat(item["action_time"]) >= since
        ]

        messages = [
            dict(item)
            for item in MESSAGES_LOG
            if item["chat_id"] == target_id
            and datetime.fromisoformat(item["sent_at"]) >= since
        ]

    downloads.sort(key=lambda item: item["action_time"], reverse=True)
    messages.sort(key=lambda item: item["sent_at"], reverse=True)

    def fmt(value):
        try:
            dt = datetime.fromisoformat(value.replace("Z", "+00:00"))

            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)

            return dt.astimezone(TEHRAN).strftime("%Y-%m-%d %H:%M")
        except Exception:
            return str(value)

    lines = [
        f"📊 فعالیت ۲۴ ساعت اخیر کاربر {target_id}",
        "───────────────",
        f"📥 دانلودها ({len(downloads)}):",
    ]

    if downloads:
        for item in downloads:
            lines.append(f"• {fmt(item['action_time'])} — {item['url'][:60]}")
    else:
        lines.append("• بدون دانلود")

    lines.extend([
        "───────────────",
        f"✍️ پیام‌های ثبت‌شده ({len(messages)}):",
    ])

    if messages:
        for item in messages:
            lines.append(f"• {fmt(item['sent_at'])} — {item['message_text'][:60]}")
    else:
        lines.append("• بدون پیام")

    report = "\n".join(lines)

    if len(report) > MAX_REPORT_CHARS:
        report = report[:MAX_REPORT_CHARS] + "\n… (کوتاه‌شده)"

    return report


# ============================================================
# Soroush API
# ============================================================

def api(method, timeout=60, **params):
    if not BOT_TOKEN:
        print("[CONFIG ERROR] BOT_TOKEN is not configured.", flush=True)
        return {"ok": False, "description": "BOT_TOKEN is not configured"}

    try:
        response = _session.post(
            f"{API_BASE}/{method}",
            json=params,
            timeout=timeout,
        )
        return response.json()
    except Exception as exc:
        print(f"[API ERROR] {method}: {exc}", flush=True)
        return {"ok": False, "description": str(exc)}


def send(chat_id, message_text, reply_to=None, keyboard=None):
    params = {"chat_id": chat_id, "text": message_text}

    if reply_to:
        params["reply_to_message_id"] = reply_to

    if keyboard:
        params["reply_markup"] = keyboard

    return api("sendMessage", **params)


def delete_message(chat_id, message_id):
    if not message_id:
        return {"ok": False}

    return api(
        "deleteMessage",
        chat_id=chat_id,
        message_id=message_id,
    )


def _send_media(chat_id, file_path, field_name, endpoint, timeout, caption=None, reply_to=None):
    url = f"{API_BASE}/{endpoint}"

    try:
        with open(file_path, "rb") as file_obj:
            files = {field_name: file_obj}
            data = {"chat_id": chat_id}

            if caption:
                data["caption"] = caption[:1000]

            if reply_to:
                data["reply_to_message_id"] = reply_to

            response = _media_session.post(
                url,
                data=data,
                files=files,
                timeout=timeout,
            )
            return response.json()

    except Exception as exc:
        print(f"[{endpoint.upper()} ERROR] {exc}", flush=True)
        return {"ok": False, "description": str(exc)}


def send_video(chat_id, video_path, caption=None, reply_to=None):
    return _send_media(
        chat_id, video_path, "video", "sendVideo", 180,
        caption=caption, reply_to=reply_to,
    )


def send_photo(chat_id, photo_path, caption=None, reply_to=None):
    return _send_media(
        chat_id, photo_path, "photo", "sendPhoto", 120,
        caption=caption, reply_to=reply_to,
    )


# ============================================================
# Date and greeting
# ============================================================

def iran_datetime_str():
    now = datetime.now(TEHRAN)
    jalali_now = jdatetime.datetime.fromgregorian(datetime=now)
    return jalali_now.strftime("%A %d %B %Y  -  %H:%M:%S")


def greeting_time():
    hour = datetime.now(TEHRAN).hour

    if 5 <= hour < 12:
        return "صبح بخیر"
    if 12 <= hour < 17:
        return "ظهر بخیر"
    if 17 <= hour < 21:
        return "عصر بخیر"
    return "شب بخیر"


# ============================================================
# Price lookup with cache
# ============================================================

_price_cache = {"data": None, "ts": 0}
_price_lock = threading.Lock()


def get_prices():
    now_ts = time.time()

    with _price_lock:
        if _price_cache["data"] and now_ts - _price_cache["ts"] < 60:
            return _price_cache["data"]

    try:
        response = _session.get(
            "https://call1.tgju.org/ajax.json",
            timeout=8,
            headers={"User-Agent": "Mozilla/5.0"},
        )
        response.raise_for_status()
        current = response.json().get("current", {})

        def find(*keys):
            for key in keys:
                value = current.get(key, {}).get("p", "")
                if value and value != "0":
                    return value
            return "—"

        text = (
            "💰 قیمت‌های لحظه‌ای\n"
            "───────────────\n"
            f"💵 دلار: {find('price_dollar_rl', 'dollar_rl')} ریال\n"
            "───────────────\n"
            f"🥇 گرم طلا: {find('geram18')} ریال\n"
            f"🪙 سکه: {find('sekee', 'sekke_emami')} ریال\n"
            f"🪙 نیم: {find('nim', 'sekke_nim')} ریال\n"
            f"🪙 ربع: {find('rob', 'sekke_rob')} ریال\n"
            "───────────────\n"
            f"🕐 {iran_datetime_str()}"
        )

        with _price_lock:
            _price_cache["data"] = text
            _price_cache["ts"] = now_ts

        return text

    except Exception as exc:
        print(f"[PRICE ERROR] {exc}", flush=True)
        return "⚠️ دریافت قیمت‌ها در حال حاضر امکان‌پذیر نیست."


# ============================================================
# Instagram URL detection
# ============================================================

_INSTA_RE = re.compile(
    r"(?:https?://)?(?:www\.)?instagram\.com/"
    r"(?:reel|reels|p|tv|stories)/",
    re.IGNORECASE,
)

_INSTA_LINK_RE = re.compile(
    r"(?:https?://)?(?:www\.)?instagram\.com/"
    r"(?:reel|reels|p|tv|stories)/[^\s<>\"']+",
    re.IGNORECASE,
)


def is_instagram_url(text):
    return bool(_INSTA_RE.search(text or ""))


def _normalize_instagram_link(link):
    link = link.strip().rstrip(".,!?،؛)]}>\"'")

    if link and not link.startswith(("http://", "https://")):
        link = "https://" + link

    return link


def extract_instagram_links(text):
    links = []

    for match in _INSTA_LINK_RE.finditer(text or ""):
        link = _normalize_instagram_link(match.group(0))
        if link and link not in links:
            links.append(link)

    if not links and is_instagram_url(text):
        cleaned = _normalize_instagram_link(text)
        if cleaned.startswith(("http://", "https://")):
            links.append(cleaned)

    return links


# ============================================================
# Instagram download and upload
# ============================================================

def download_and_send_instagram(chat_id, url, reply_to=None):
    """
    Download media from FastSaver and upload it to Soroush.
    Returns True if at least one item was sent, False otherwise.
    """
    temp_files = []
    progress_message_id = None
    sent_any = False
    attempted_any = False

    try:
        progress_result = send(
            chat_id,
            "📥 در حال دریافت و ارسال محتوا...",
            reply_to,
        )

        if progress_result.get("ok"):
            progress_message_id = progress_result.get("result", {}).get("message_id")

        response = _session.get(
            FASTSAVER_ENDPOINT,
            params={"url": url},
            headers={"X-Api-Key": FASTSAVER_API_KEY},
            timeout=30,
        )
        response.raise_for_status()
        data = response.json()

        if not data.get("ok"):
            error = data.get(
                "detail",
                data.get("error", "خطای ناشناخته در دریافت محتوا"),
            )
            send(chat_id, f"⚠️ {error}", reply_to)
            return False

        media_type = data.get("type", "")
        general_caption = data.get("caption") or data.get("title") or ""

        items = []

        if media_type == "album":
            for index, item in enumerate(data.get("items", [])):
                download_url = item.get("download_url")
                if not download_url:
                    continue

                item_caption = item.get("caption") or ""
                if not item_caption and index == 0:
                    item_caption = general_caption

                items.append((
                    download_url,
                    item.get("type", "video"),
                    item_caption,
                ))

        elif media_type in ("video", "image"):
            download_url = data.get("download_url")
            if download_url:
                items.append((download_url, media_type, general_caption))

        else:
            # Fallback: single-item responses with unknown type
            download_url = data.get("download_url")
            if download_url:
                fallback_type = "image" if media_type == "photo" else "video"
                items.append((download_url, fallback_type, general_caption))

        if not items:
            send(chat_id, "⚠️ محتوایی برای این لینک پیدا نشد.", reply_to)
            return False

        for download_url, item_type, caption in items:
            attempted_any = True
            is_video = item_type == "video"
            suffix = ".mp4" if is_video else ".jpg"

            with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as temp_file:
                temp_path = temp_file.name

            temp_files.append(temp_path)

            try:
                media_response = _media_session.get(
                    download_url,
                    stream=True,
                    timeout=(15, 180),
                )
                try:
                    media_response.raise_for_status()

                    with open(temp_path, "wb") as output_file:
                        for chunk in media_response.iter_content(chunk_size=1024 * 128):
                            if chunk:
                                output_file.write(chunk)
                finally:
                    media_response.close()
            except Exception as exc:
                print(f"[MEDIA DOWNLOAD ERROR] {exc}", flush=True)
                continue

            if os.path.getsize(temp_path) == 0:
                print("[MEDIA ERROR] Downloaded file is empty.", flush=True)
                continue

            if is_video:
                result = send_video(chat_id, temp_path, caption=caption or None, reply_to=reply_to)
            else:
                result = send_photo(chat_id, temp_path, caption=caption or None, reply_to=reply_to)

            if result.get("ok"):
                sent_any = True
            else:
                print(f"[SEND MEDIA FAILED] {result}", flush=True)

        return sent_any

    except requests.exceptions.Timeout:
        send(chat_id, "⚠️ زمان دریافت محتوا به پایان رسید.", reply_to)
        return sent_any

    except requests.exceptions.RequestException as exc:
        print(f"[FASTSAVER NETWORK ERROR] {exc}", flush=True)
        send(chat_id, "⚠️ خطا در ارتباط با سرویس دریافت محتوا.", reply_to)
        return sent_any

    except Exception as exc:
        print(f"[INSTAGRAM ERROR] {exc}", flush=True)
        send(chat_id, "⚠️ هنگام دریافت یا ارسال محتوا خطایی رخ داد.", reply_to)
        return sent_any

    finally:
        if progress_message_id:
            try:
                delete_message(chat_id, progress_message_id)
            except Exception as exc:
                print(f"[PROGRESS DELETE ERROR] {exc}", flush=True)

        for file_path in temp_files:
            try:
                if os.path.exists(file_path):
                    os.unlink(file_path)
            except Exception as exc:
                print(f"[TEMP FILE DELETE ERROR] {exc}", flush=True)


def process_instagram(chat_id, url, msg_id):
    if not try_consume_daily(chat_id):
        send(
            chat_id,
            "⛔ سهمیه دانلود امروز شما تمام شده است.\n\n"
            f"🔋 محدودیت روزانه: {FREE_LIMIT} دانلود\n"
            "🕛 سهمیه در ساعت ۰۰:۰۰ به وقت تهران شارژ می‌شود.",
            msg_id,
            MAIN_MENU,
        )
        return

    try:
        success = download_and_send_instagram(chat_id, url, msg_id)
    except Exception as exc:
        print(f"[PROCESS INSTA ERROR] {exc}", flush=True)
        success = False

    if success:
        log_download(chat_id, url)
        remaining = get_free_remaining(chat_id)
        send(
            chat_id,
            "✅ دریافت و ارسال محتوا با موفقیت انجام شد.\n\n"
            f"🔋 سهمیه باقی‌مانده امروز: {remaining} از {FREE_LIMIT}",
            msg_id,
            MAIN_MENU,
        )
    else:
        refund_daily_usage(chat_id)
        send(
            chat_id,
            "⚠️ دریافت یا ارسال محتوا ناموفق بود.\n"
            "سهمیه دانلود شما کسر نشد.\n\n"
            "🔁 لطفاً دوباره تلاش کنید.",
            msg_id,
            MAIN_MENU,
        )


# ============================================================
# Bot state (kept for future multi-step flows)
# ============================================================

USER_STATE = {}
_state_lock = threading.Lock()

STATE_MAIN = "main"


def get_state(chat_id, default=STATE_MAIN):
    with _state_lock:
        return USER_STATE.get(chat_id, default)


def set_state(chat_id, value):
    with _state_lock:
        USER_STATE[chat_id] = value


# ============================================================
# Flask health routes
# ============================================================

@app.route("/")
@app.route("/health")
@app.route("/Health")
def health_check():
    return "Bot is alive and running!", 200


# ============================================================
# Admin command handlers
# ============================================================

def _handle_admin_command(chat_id, text, message_id):
    """
    Returns True if the command was handled by the admin layer.
    Only invoked when chat_id == ADMIN_ID.
    """
    if text == "/users":
        rows = get_all_users()

        if not rows:
            send(chat_id, "هنوز کاربری ثبت نشده است.", message_id)
            return True

        report_lines = [
            "👥 فهرست کاربران",
            "───────────────",
            f"تعداد کل: {len(rows)}",
        ]

        for row in rows[:50]:
            blocked = "🚫" if row["is_blocked"] else "✅"
            name = row["first_name"] or "بدون نام"
            remaining = get_free_remaining(row["chat_id"])
            report_lines.append(
                f"{blocked} {name} | ID: {row['chat_id']} | "
                f"باقی‌مانده امروز: {remaining}"
            )

        if len(rows) > 50:
            report_lines.append(f"\nنمایش ۵۰ کاربر اول از {len(rows)} کاربر.")

        send(chat_id, "\n".join(report_lines), message_id)
        return True

    if text.startswith("/block "):
        try:
            target = int(text.split(maxsplit=1)[1])
            found = block_user(target, blocked=True)
            send(
                chat_id,
                "✅ کاربر مسدود شد." if found else "⚠️ کاربر در دیتابیس پیدا نشد.",
                message_id,
            )
        except Exception:
            send(chat_id, "فرمت صحیح: /block 123456789", message_id)
        return True

    if text.startswith("/unblock "):
        try:
            target = int(text.split(maxsplit=1)[1])
            found = block_user(target, blocked=False)
            send(
                chat_id,
                "✅ کاربر رفع مسدود شد." if found else "⚠️ کاربر در دیتابیس پیدا نشد.",
                message_id,
            )
        except Exception:
            send(chat_id, "فرمت صحیح: /unblock 123456789", message_id)
        return True

    if text.startswith("/all"):
        body = text[len("/all"):].strip()

        if not body:
            send(chat_id, "فرمت صحیح: /all متن پیام", message_id)
            return True

        sent_count, failed_count = broadcast_to_all(body)
        send(
            chat_id,
            f"📤 ارسال همگانی تمام شد.\n"
            f"✅ موفق: {sent_count}\n"
            f"⚠️ ناموفق: {failed_count}",
            message_id,
        )
        return True

    if text.startswith("/send"):
        parts = text.split(maxsplit=2)

        if len(parts) < 3:
            send(chat_id, "فرمت صحیح: /send chatid متن پیام", message_id)
            return True

        try:
            target = int(parts[1])
        except ValueError:
            send(chat_id, "شناسه کاربر باید عدد باشد.", message_id)
            return True

        ok = send_to_one(target, parts[2])
        send(
            chat_id,
            "✅ پیام ارسال شد." if ok else "⚠️ ارسال پیام ناموفق بود.",
            message_id,
        )
        return True

    if text.startswith("/delete"):
        parts = text.split()

        if len(parts) < 2:
            send(chat_id, "فرمت:\n/delete all\n/delete chatid", message_id)
            return True

        if parts[1] == "all":
            deleted, failed = delete_admin_broadcasts(kind="all")
            send(
                chat_id,
                f"🗑 حذف‌شده: {deleted}\n⚠️ ناموفق: {failed}",
                message_id,
            )
            return True

        try:
            target = int(parts[1])
        except ValueError:
            send(chat_id, "شناسه کاربر باید عدد باشد.", message_id)
            return True

        deleted, failed = delete_admin_broadcasts(chat_id=target)
        send(
            chat_id,
            f"🗑 حذف‌شده برای {target}: {deleted}\n⚠️ ناموفق: {failed}",
            message_id,
        )
        return True

    if text.startswith("/factor"):
        parts = text.split()

        if len(parts) < 2:
            send(chat_id, "فرمت صحیح: /factor chatid", message_id)
            return True

        try:
            target = int(parts[1])
        except ValueError:
            send(chat_id, "شناسه کاربر باید عدد باشد.", message_id)
            return True

        send(chat_id, factor_last_24h(target), message_id)
        return True

    return False


# ============================================================
# Main message handler
# ============================================================

def handle_message(chat_id, text, message_id, chat_meta):
    is_new = save_user(
        chat_id,
        chat_meta.get("first_name", ""),
        chat_meta.get("username", ""),
    )

    # Blocked users: notify and stop (admin is never blocked from control).
    if is_user_blocked(chat_id) and chat_id != ADMIN_ID:
        send(
            chat_id,
            "⛔ دسترسی شما به ربات مسدود شده است.",
            message_id,
        )
        return

    # Log user messages (for admin reports)
    if text and not text.startswith("/"):
        log_message(chat_id, text)

    # Admin commands (only when admin is configured)
    if ADMIN_ID and chat_id == ADMIN_ID:
        if _handle_admin_command(chat_id, text, message_id):
            return

    # Instagram links
    if is_instagram_url(text):
        links = extract_instagram_links(text)

        if not links:
            send(
                chat_id,
                "⚠️ لینک اینستاگرام معتبر تشخیص داده نشد.",
                message_id,
                MAIN_MENU,
            )
            return

        for link in links:
            process_instagram(chat_id, link, message_id)

        return

    # Profanity filter
    try:
        if profanity_filter.contains_profanity(text):
            send(
                chat_id,
                "⚠️ پیام حاوی الفاظ نامناسب است.",
                message_id,
                MAIN_MENU,
            )
            return
    except Exception as exc:
        print(f"[PROFANITY FILTER ERROR] {exc}", flush=True)

    # /start
    if text.startswith("/start"):
        set_state(chat_id, STATE_MAIN)

        remaining = get_free_remaining(chat_id)
        quota_text = f"🆓 سهمیه امروز: {remaining} از {FREE_LIMIT} دانلود"
        name = chat_meta.get("first_name") or "دوست عزیز"

        if is_new:
            welcome = (
                f"{greeting_time()} {name} عزیز 🌟\n"
                "به ربات خوش آمدید!\n"
                f"🕐 {iran_datetime_str()}\n"
                "───────────────\n"
                f"{quota_text}\n\n"
                "💡 لینک ریلز، پست یا محتوای عمومی اینستاگرام را "
                "ارسال کنید تا دریافت و برایتان ارسال شود.\n\n"
                "از منوی زیر هم می‌توانید استفاده کنید:"
            )
        else:
            welcome = (
                f"سلام دوباره {name} 👋\n"
                f"{quota_text}\n\n"
                "💡 لینک اینستاگرام را ارسال کنید تا دریافت شود."
            )

        send(chat_id, welcome, message_id, MAIN_MENU)
        return

    # Back to main menu
    if text == BTN_BACK:
        set_state(chat_id, STATE_MAIN)
        send(chat_id, "🏠 به منوی اصلی بازگشتید.", message_id, MAIN_MENU)
        return

    # Prices
    if text == BTN_PRICES:
        set_state(chat_id, STATE_MAIN)
        send(chat_id, get_prices(), message_id, MAIN_MENU)
        return

    # Creator info
    if text == BTN_CREATOR:
        set_state(chat_id, STATE_MAIN)
        send(
            chat_id,
            "👨‍💻 اطلاعات سازنده\n"
            "───────────────\n"
            "توسعه‌دهنده: @akh_133\n"
            "📩 ارتباط و پشتیبانی: @akh_133\n"
            "───────────────",
            message_id,
            MAIN_MENU,
        )
        return

    # Fallback
    send(
        chat_id,
        "⚠️ لطفاً یکی از گزینه‌های منو را انتخاب کنید.\n\n"
        "💡 برای دریافت محتوا، لینک اینستاگرام را ارسال کنید.",
        message_id,
        MAIN_MENU,
    )


# ============================================================
# Worker pool and polling loop
# ============================================================

_executor = ThreadPoolExecutor(
    max_workers=10,
    thread_name_prefix="message-worker",
)


def safe_handle(chat_id, text, message_id, chat_meta):
    try:
        handle_message(chat_id, text, message_id, chat_meta)
    except Exception as exc:
        print(f"[HANDLE ERROR] {exc}", flush=True)
        try:
            send(
                chat_id,
                "⚠️ خطای داخلی رخ داد. لطفاً دوباره تلاش کنید.",
                message_id,
                MAIN_MENU,
            )
        except Exception as send_exc:
            print(f"[HANDLE ERROR NOTIFY FAIL] {send_exc}", flush=True)


def bot_loop():
    offset = 0
    print("BOT STARTED", flush=True)

    while True:
        try:
            result = api(
                "getUpdates",
                timeout=40,
                offset=offset,
                limit=100,
                allowed_updates=["message"],
            )

            if not result.get("ok"):
                time.sleep(3)
                continue

            for update in result.get("result", []):
                update_id = update.get("update_id")
                if update_id is None:
                    continue

                offset = update_id + 1

                message = update.get("message")
                if not message:
                    continue

                text = (message.get("text") or "").strip()
                chat_id = message.get("chat", {}).get("id")
                message_id = message.get("message_id")

                if not text or chat_id is None or message_id is None:
                    continue

                chat_meta = message.get("chat", {})

                print(
                    f"[MESSAGE] chat_id={chat_id} | "
                    f"name={chat_meta.get('first_name', '')} | "
                    f"text={text[:120]}",
                    flush=True,
                )

                _executor.submit(
                    safe_handle,
                    chat_id,
                    text,
                    message_id,
                    chat_meta,
                )

        except Exception as exc:
            print(f"[POLLING LOOP ERROR] {exc}", flush=True)
            time.sleep(3)


# ============================================================
# Application startup
# ============================================================

if __name__ == "__main__":
    if not BOT_TOKEN:
        raise RuntimeError("BOT_TOKEN environment variable is missing.")

    if not FASTSAVER_API_KEY:
        raise RuntimeError("FASTSAVER_API_KEY environment variable is missing.")

    if ADMIN_ID:
        print(f"[CONFIG] Admin ID: {ADMIN_ID}", flush=True)
    else:
        print("[CONFIG WARNING] ADMIN_ID is not configured; admin panel disabled.", flush=True)

    threading.Thread(
        target=bot_loop,
        daemon=True,
        name="soroush-polling",
    ).start()

    port = int(os.environ.get("PORT", "10000"))

    app.run(
        host="0.0.0.0",
        port=port,
        threaded=True,
    )
