import os
import tempfile
import asyncio
import threading
from pathlib import Path

from PIL import Image
from flask import Flask
import aiohttp

from aiosplus import Bot
from aiosplus.types import InputMediaPhoto, InputFile

# ================== تنظیمات ==================
BOT_TOKEN = os.environ.get("SOROUSH_BOT_TOKEN", "71350806:yipKJ63RVUnJ-N3sMLtsx3w7o_K7Dz0uVv8")
API_BASE = f"https://api.splus.ir/bot{BOT_TOKEN}"

bot = Bot(token=BOT_TOKEN)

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

# ================== پردازش تصویر ==================
def apply_watermark(base_path, wm_path, out_path):
    base = Image.open(base_path).convert("RGBA")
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

# ================== پردازش و ارسال گروهی ==================
async def process_and_send(chat_id, session):
    photo_ids = session["photos"]
    wm_id = session["watermark"]
    processed_paths = []

    try:
        await bot.send_message(chat_id, "⏳ در حال پردازش تصاویر...")

        wm_path = tempfile.mktemp(suffix=".png")
        await download_file(wm_id, wm_path)

        for pid in photo_ids:
            try:
                base_path = tempfile.mktemp(suffix=".jpg")
                await download_file(pid, base_path)
                out_path = tempfile.mktemp(suffix=".jpg")
                apply_watermark(base_path, wm_path, out_path)
                processed_paths.append(out_path)
                os.unlink(base_path)
            except Exception as e:
                print(f"[PROCESS ERROR] {e}", flush=True)

        if not processed_paths:
            await bot.send_message(chat_id, "❌ هیچ تصویری پردازش نشد.")
            return

        # مستقیماً با InputFile آلبوم را ارسال کنید، بدون نیاز به آپلود قبلی
        # بر اساس مستندات aiosplus، send_media_group از فایل محلی پشتیبانی می‌کند [citation:2][citation:3]
        for i in range(0, len(processed_paths), 10):
            batch = processed_paths[i:i + 10]
            media = [InputMediaPhoto(media=InputFile(Path(p))) for p in batch]
            try:
                await bot.send_media_group(chat_id=chat_id, media=media)
            except Exception as e:
                print(f"[ALBUM ERROR] batch {i//10}: {e}", flush=True)
                # راه‌حل جایگزین: اگر InputFile شکست خورد، ابتدا آپلود کنید و سپس پیام را حذف کنید
                await fallback_upload_and_delete(chat_id, batch, i//10)

        await bot.send_message(chat_id, f"✅ پردازش کامل شد، {len(processed_paths)} تصویر ارسال شد.")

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


async def fallback_upload_and_delete(chat_id, batch_paths, batch_idx):
    """راه‌حل جایگزین: ابتدا آپلود کنید، file_id را دریافت کنید، پیام را حذف کنید، سپس آلبوم را ارسال کنید"""
    uploaded_ids = []
    upload_msg_ids = []
    for p in batch_paths:
        try:
            msg = await bot.send_photo(chat_id=chat_id, photo=InputFile(Path(p)))
            # تلاش برای استخراج file_id
            fid = None
            if hasattr(msg, 'photo') and msg.photo:
                fid = msg.photo[-1].file_id if isinstance(msg.photo, list) else msg.photo.file_id
            if fid:
                uploaded_ids.append(fid)
            # شناسه پیام را برای حذف ثبت کنید
            if hasattr(msg, 'message_id'):
                upload_msg_ids.append(msg.message_id)
        except Exception as e:
            print(f"[FALLBACK UPLOAD ERROR] {e}", flush=True)

    # حذف پیام‌های آپلود شده، جلوگیری از اینکه کاربر تکرار ببیند
    for mid in upload_msg_ids:
        try:
            await bot.delete_message(chat_id=chat_id, message_id=mid)
        except Exception as e:
            print(f"[DELETE ERROR] {e}", flush=True)

    if uploaded_ids:
        media = [InputMediaPhoto(media=fid) for fid in uploaded_ids]
        try:
            await bot.send_media_group(chat_id=chat_id, media=media)
        except Exception as e:
            print(f"[FALLBACK ALBUM ERROR] batch {batch_idx}: {e}", flush=True)


# ================== حلقه اصلی ربات ==================
async def bot_loop():
    last_update_id = 0
    while True:
        try:
            updates = await bot.get_updates(offset=last_update_id + 1, timeout=30)
            for u in updates:
                # کلید: ابتدا offset را به‌روزرسانی کنید، سپس پردازش کنید، جلوگیری از دریافت تکراری
                last_update_id = max(last_update_id, u.update_id)
                msg = u.message
                if not msg:
                    continue
                cid = msg.chat.id
                text = (msg.text or "").strip()

                if text == "/start":
                    user_sessions[cid] = {"photos": [], "watermark": None, "step": "collecting"}
                    await bot.send_message(cid, "📸 لطفاً تصاویر را ارسال کنید.\nپس از اتمام، ✅ را بفرستید.")
                    continue

                sess = user_sessions.get(cid)
                if not sess:
                    await bot.send_message(cid, "لطفاً ابتدا /start را بفرستید.")
                    continue

                if text == "✅" and sess["step"] == "collecting":
                    if not sess["photos"]:
                        await bot.send_message(cid, "هنوز تصویری ارسال نکرده‌اید.")
                        continue
                    sess["step"] = "waiting_wm"
                    await bot.send_message(cid, "✅ دریافت شد. لطفاً فایل PNG واترمارک را **به صورت فایل** ارسال کنید.")
                    continue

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

                if msg.photo and sess["step"] == "collecting":
                    fid = msg.photo[-1].file_id
                    sess["photos"].append(fid)
                    await bot.send_message(cid, f"دریافت شد ({len(sess['photos'])} تصویر)")
                    continue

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