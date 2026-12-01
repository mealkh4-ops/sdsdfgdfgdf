کimport os
import tempfile
import asyncio
from PIL import Image
from aiosplus import Bot
from aiosplus.types import InputMediaPhoto
import aiohttp

BOT_TOKEN = os.environ.get("SOROUSH_BOT_TOKEN", "71350806:yipKJ63RVUnJ-N3sMLtsx3w7o_K7Dz0uVv8")
bot = Bot(token=BOT_TOKEN)

# {chat_id: {"photos": [file_id...], "watermark": file_id|None, "step": "collecting"|"waiting_wm"|"processing"}}
user_sessions = {}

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

async def download_file(file_id, save_path):
    async with aiohttp.ClientSession() as session:
        url = f"https://api.splus.ir/bot{BOT_TOKEN}/getFile"
        async with session.post(url, json={"file_id": file_id}) as resp:
            data = await resp.json()
        if not data.get("ok"):
            raise Exception(f"getFile failed: {data}")
        file_path = data["result"]["file_path"]
        async with session.get(f"https://api.splus.ir/file/bot{BOT_TOKEN}/{file_path}") as resp:
            with open(save_path, "wb") as f:
                f.write(await resp.read())

async def process_and_send(chat_id, session):
    photo_ids = session["photos"]
    wm_id = session["watermark"]
    processed_paths = []
    uploaded_file_ids = []

    try:
        await bot.send_message(chat_id, "⏳ در حال پردازش تصاویر، لطفاً صبر کنید...")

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
                print(f"[PROCESS ERROR] {e}")

        if not processed_paths:
            await bot.send_message(chat_id, "❌ هیچ تصویری با موفقیت پردازش نشد.")
            return

        # مرحله اول: آپلود یک به یک برای دریافت file_id
        for i, p in enumerate(processed_paths):
            try:
                with open(p, "rb") as f:
                    msg = await bot.send_photo(chat_id=chat_id, photo=f)
                fid = msg.photo[-1].file_id
                uploaded_file_ids.append(fid)
            except Exception as e:
                print(f"[UPLOAD ERROR] photo {i}: {e}")

        if not uploaded_file_ids:
            await bot.send_message(chat_id, "❌ آپلود تصاویر ناموفق بود.")
            return

        # مرحله دوم: ارسال آلبوم با دسته‌بندی ۱۰ تایی (فقط file_id)
        for i in range(0, len(uploaded_file_ids), 10):
            batch = uploaded_file_ids[i:i + 10]
            media = [InputMediaPhoto(media=fid) for fid in batch]
            try:
                await bot.send_media_group(chat_id=chat_id, media=media)
            except Exception as e:
                print(f"[ALBUM ERROR] batch {i//10}: {e}")
                await bot.send_message(chat_id, f"⚠️ ارسال دسته {i//10+1} ناموفق بود: {e}")

        await bot.send_message(chat_id, f"✅ پردازش کامل شد، مجموعاً {len(uploaded_file_ids)} تصویر ارسال شد.")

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

# ========== مدیریت پیام (aiosplus با polling ساده) ==========
# توجه: روش ثبت handler در aiosplus واقعی باید بر اساس مستندات باشد،
# در زیر یک حلقه polling ساده برای شروع نوشته شده است، ممکن است نیاز به تنظیم داشته باشد
async def main():
    last_update_id = 0
    while True:
        try:
            updates = await bot.get_updates(offset=last_update_id + 1, timeout=30)
            for u in updates:
                last_update_id = u.update_id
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
            print(f"[LOOP ERROR] {e}")
            await asyncio.sleep(3)

if __name__ == "__main__":
    asyncio.run(main())