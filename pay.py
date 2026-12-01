import os
import tempfile
import asyncio
import threading
from pathlib import Path

from PIL import Image, ImageEnhance
from flask import Flask
import aiohttp

from aiosplus import Bot
from aiosplus.types import InputFile

# ================== تنظیمات ==================
BOT_TOKEN = os.environ.get("SOROUSH_BOT_TOKEN", "71350806:2bjTQBxz0WnVon7ccZIyCV4RdEQL00y-FHI")
API_BASE = f"https://api.splus.ir/bot{BOT_TOKEN}"

bot = Bot(token=BOT_TOKEN)

# وضعیت هر کاربر: {chat_id: {"photos": [...], "watermark": file_id, "step": "...", "mode": "wm_only"|"wm_filter"}}
user_sessions = {}

# ================== سرور سلامت Render ==================
health_app = Flask(__name__)

@health_app.route("/")
@health_app.route("/health")
def health():
    return "Bot is running", 200

def run_health_server():
    port = int(os.environ.get("PORT", 10000))
    health_app.run(host="0.0.0.0", port=port)

# ================== فیلترهای تصویری ==================
def apply_filters(img: Image.Image) -> Image.Image:
    """کنتراست ۱۰٪، اشباع رنگ ۱۵٪، روشنایی ۱۰٪ افزایش"""
    # کنتراست +۱۰٪
    img = ImageEnhance.Contrast(img).enhance(1.10)
    # اشباع رنگ +۱۵٪
    img = ImageEnhance.Color(img).enhance(1.16)
    # روشنایی +۱۰٪
    img = ImageEnhance.Brightness(img).enhance(1.25)
    return img


# ================== پردازش تصویر ==================
def process_image(base_path, wm_path, out_path, apply_filter: bool):
    base = Image.open(base_path).convert("RGB")

    # اعمال فیلترها (قبل از واترمارک)
    if apply_filter:
        base = apply_filters(base)

    base = base.convert("RGBA")
    wm = Image.open(wm_path).convert("RGBA")

    target_w = int(base.width * 0.12)
    ratio = target_w / wm.width
    wm = wm.resize((target_w, int(wm.height * ratio)), Image.Resampling.LANCZOS)

    x = (base.width - wm.width) // 2
    y = base.height - wm.height - int(base.height * 0.03)
    base.alpha_composite(wm, (x, y))
    base.convert("RGB").save(out_path, quality=92)

# ================== دانلود فایل از سروش ==================
async def download_file(file_id, save_path):
    async with aiohttp.ClientSession() as session:
        url = f"{API_BASE}/getFile"
        async with session.post(url, json={"file_id": file_id}) as resp:
            data = await resp.json()
        if not data.get("ok"):
            raise Exception(f"getFile failed: {data}")
        file_path = data["result"]["file_path"]
        async with session.get(f"https://api.splus.ir/file/bot{BOT_TOKEN}/{file_path}") as resp:
            with open(save_path, "wb") as f:
                f.write(await resp.read())

# ================== پردازش و ارسال ==================
async def process_and_send(chat_id, session):
    photo_ids = session["photos"]
    wm_id = session["watermark"]
    mode = session.get("mode", "wm_only")
    apply_filter = (mode == "wm_filter")
    processed_paths = []

    try:
        mode_label = "واترمارک + فیلتر" if apply_filter else "فقط واترمارک"
        await bot.send_message(chat_id, f"⏳ در حال پردازش تصاویر (حالت: {mode_label})...")

        wm_path = tempfile.mktemp(suffix=".png")
        await download_file(wm_id, wm_path)

        for pid in photo_ids:
            try:
                base_path = tempfile.mktemp(suffix=".jpg")
                await download_file(pid, base_path)
                out_path = tempfile.mktemp(suffix=".jpg")
                process_image(base_path, wm_path, out_path, apply_filter)
                processed_paths.append(out_path)
                os.unlink(base_path)
            except Exception as e:
                print(f"[PROCESS ERROR] {e}", flush=True)

        if not processed_paths:
            await bot.send_message(chat_id, "❌ هیچ تصویری پردازش نشد.")
            return

        sent_count = 0
        for i, p in enumerate(processed_paths):
            try:
                await bot.send_photo(
                    chat_id=chat_id,
                    photo=InputFile(Path(p)),
                )
                sent_count += 1
            except Exception as e:
                print(f"[SEND PHOTO ERROR] photo {i}: {e}", flush=True)

        await bot.send_message(chat_id, f"✅ پردازش کامل شد، {sent_count} تصویر ارسال شد.")

    finally:
        for p in processed_paths:
            try:
                os.unlink(p)
            except:
                pass
        try:
            os.unlink(wm_path)
        except:
            pass
        user_sessions.pop(chat_id, None)

# ================== منو ==================
MENU_TEXT = (
    "لطفاً حالت پردازش را انتخاب کنید:\n\n"
    "1️⃣ فقط واترمارک (بدون تغییر رنگ و نور)\n"
    "2️⃣ واترمارک + فیلتر (کنتراست +۱۰٪، اشباع +۱۵٪، روشنایی +۱۰٪)\n\n"
    "عدد ۱ یا ۲ را بفرستید."
)

# ================== حلقه اصلی ربات ==================
async def bot_loop():
    last_update_id = 0
    while True:
        try:
            updates = await bot.get_updates(offset=last_update_id + 1, timeout=30)
            for u in updates:
                last_update_id = max(last_update_id, u.update_id)
                msg = u.message
                if not msg:
                    continue
                cid = msg.chat.id
                text = (msg.text or "").strip()

                if text == "/start":
                    user_sessions[cid] = {
                        "photos": [],
                        "watermark": None,
                        "step": "choose_mode",
                        "mode": None,
                    }
                    await bot.send_message(cid, "سلام! 👋\n\n" + MENU_TEXT)
                    continue

                sess = user_sessions.get(cid)
                if not sess:
                    await bot.send_message(cid, "لطفاً ابتدا /start را بفرستید.")
                    continue

                # انتخاب حالت
                if sess["step"] == "choose_mode":
                    if text == "1":
                        sess["mode"] = "wm_only"
                        sess["step"] = "collecting"
                        await bot.send_message(cid, "✅ حالت «فقط واترمارک» انتخاب شد.\n\n📸 لطفاً تصاویر را ارسال کنید.\nپس از اتمام، ✅ را بفرستید.")
                    elif text == "2":
                        sess["mode"] = "wm_filter"
                        sess["step"] = "collecting"
                        await bot.send_message(cid, "✅ حالت «واترمارک + فیلتر» انتخاب شد.\n\n📸 لطفاً تصاویر را ارسال کنید.\nپس از اتمام، ✅ را بفرستید.")
                    else:
                        await bot.send_message(cid, "⚠️ لطفاً فقط عدد ۱ یا ۲ را بفرستید.\n\n" + MENU_TEXT)
                    continue

                # دریافت ✅ (پایان عکس‌ها)
                if text == "✅" and sess["step"] == "collecting":
                    if not sess["photos"]:
                        await bot.send_message(cid, "هنوز تصویری ارسال نکرده‌اید.")
                        continue
                    sess["step"] = "waiting_wm"
                    await bot.send_message(cid, "✅ دریافت شد. لطفاً فایل PNG واترمارک را **به صورت فایل** ارسال کنید.")
                    continue

                # دریافت واترمارک
                if sess["step"] == "waiting_wm" and msg.document:
                    doc = msg.document
                    if doc.mime_type and "png" in doc.mime_type:
                        sess["watermark"] = doc.file_id
                        sess["step"] = "processing"
                        asyncio.create_task(process_and_send(cid, sess))
                        continue
                    else:
                        await bot.send_message(cid, "⚠️ لطفاً فایل PNG ارسال کنید.")
                        continue

                # دریافت تصویر
                if msg.photo and sess["step"] == "collecting":
                    fid = msg.photo[-1].file_id
                    sess["photos"].append(fid)
                    await bot.send_message(cid, f"دریافت شد ({len(sess['photos'])} تصویر)")
                    continue

                # دریافت تصویر به صورت فایل
                if msg.document and sess["step"] == "collecting":
                    doc = msg.document
                    if doc.mime_type and doc.mime_type.startswith("image/"):
                        sess["photos"].append(doc.file_id)
                        await bot.send_message(cid, f"دریافت شد ({len(sess['photos'])} تصویر)")
                    continue

        except Exception as e:
            print(f"[LOOP ERROR] {e}", flush=True)
            await asyncio.sleep(3)

# ================== اجرا ==================
if __name__ == "__main__":
    threading.Thread(target=run_health_server, daemon=True).start()
    asyncio.run(bot_loop())