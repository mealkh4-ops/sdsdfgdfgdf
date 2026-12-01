import os
import tempfile
from PIL import Image
from radvinsplus import Bot, Filters

# ================== تنظیمات ==================
BOT_TOKEN = os.environ.get("SOROUSH_BOT_TOKEN", "71350806:yipKJ63RVUnJ-N3sMLtsx3w7o_K7Dz0uVv8")
bot = Bot(BOT_TOKEN)

# وضعیت هر کاربر: {chat_id: {"photos": [file_id, ...], "watermark": file_id|None}}
user_sessions = {}

# ================== توابع پردازش تصویر ==================
def apply_watermark(base_path, wm_path, out_path):
    """واترمارک PNG را در پایین وسط تصویر پایه قرار می‌دهد و به صورت خودکار مقیاس‌بندی می‌کند"""
    base = Image.open(base_path).convert("RGBA")
    wm = Image.open(wm_path).convert("RGBA")

    # عرض واترمارک = 12% عرض تصویر پایه
    target_w = int(base.width * 0.12)
    ratio = target_w / wm.width
    wm = wm.resize((target_w, int(wm.height * ratio)), Image.Resampling.LANCZOS)

    # موقعیت: پایین وسط، فاصله 3% از لبه پایین
    x = (base.width - wm.width) // 2
    y = base.height - wm.height - int(base.height * 0.03)

    base.alpha_composite(wm, (x, y))
    base.convert("RGB").save(out_path, quality=95)

# ================== دانلود فایل (از طریق getFile و مسیر فایل) ==================
# radvinsplus جزئیات پیاده‌سازی دانلود را مشخص نکرده است، در زیر یک تابع مرجع بر اساس قالب استاندارد Bot API ارائه شده
# در عمل باید از متدهای دانلود ارائه شده توسط کتابخانه استفاده کنید یا مستقیماً درخواست HTTP ارسال کنید
import requests

def download_file(file_id, save_path):
    # دریافت file_path (نیاز به پیاده‌سازی بر اساس متد کتابخانه یا درخواست مستقیم)
    resp = requests.post(f"https://api.splus.ir/bot{BOT_TOKEN}/getFile", json={"file_id": file_id})
    data = resp.json()
    if not data.get("ok"):
        raise Exception(f"getFile failed: {data}")
    file_path = data["result"]["file_path"]
    # دانلود فایل
    file_resp = requests.get(f"https://api.splus.ir/file/bot{BOT_TOKEN}/{file_path}")
    with open(save_path, "wb") as f:
        f.write(file_resp.content)

# ================== منطق اصلی ربات ==================
@bot.command("start")
def start(ctx):
    user_sessions[ctx.chat_id] = {"photos": [], "watermark": None}
    ctx.reply("📸 لطفاً تصاویری که نیاز به واترمارک دارند را ارسال کنید.\n"
              "پس از تکمیل ارسال، ✅ را ارسال کنید.")

@bot.on_message(filters=Filters.photo)
def on_photo(ctx):
    session = user_sessions.get(ctx.chat_id)
    if session is None:
        ctx.reply("لطفاً ابتدا /start را ارسال کنید")
        return
    # دریافت file_id تصویر با بالاترین وضوح
    file_id = ctx.message.photo[-1].file_id
    session["photos"].append(file_id)
    ctx.reply(f"دریافت شد ({len(session['photos'])} تصویر)")

@bot.on_message(filters=Filters.text)
def on_text(ctx):
    text = ctx.text.strip()
    session = user_sessions.get(ctx.chat_id)
    if session is None:
        ctx.reply("لطفاً ابتدا /start را ارسال کنید")
        return

    # مرحله 1: دریافت ✅، درخواست واترمارک
    if text == "✅" and session["watermark"] is None:
        if not session["photos"]:
            ctx.reply("هنوز تصویری دریافت نکرده‌اید، لطفاً ابتدا تصاویر را ارسال کنید.")
            return
        ctx.reply("✅ دریافت شد. لطفاً فایل PNG واترمارک را ارسال کنید (لطفاً به صورت فایل ارسال کنید تا کیفیت حفظ شود).")
        return

    # مرحله 2: دریافت واترمارک و شروع پردازش
    if session["watermark"] is None:
        # بررسی اینکه آیا فایل PNG ارسال شده است
        if hasattr(ctx.message, "document") and ctx.message.document:
            doc = ctx.message.document
            if doc.mime_type and "png" in doc.mime_type:
                session["watermark"] = doc.file_id
                ctx.reply("⏳ واترمارک دریافت شد، در حال پردازش تصاویر...")
                process_and_send(ctx.chat_id, session)
                return
        ctx.reply("لطفاً فایل PNG واترمارک را ارسال کنید، یا ابتدا ✅ را ارسال کنید.")
        return

def process_and_send(chat_id, session):
    """دانلود، افزودن واترمارک، ارسال گروهی"""
    photo_ids = session["photos"]
    wm_id = session["watermark"]
    total = len(photo_ids)
    processed = []

    try:
        # دانلود واترمارک
        wm_path = tempfile.mktemp(suffix=".png")
        download_file(wm_id, wm_path)

        for i, pid in enumerate(photo_ids):
            try:
                # دانلود تصویر اصلی
                base_path = tempfile.mktemp(suffix=".jpg")
                download_file(pid, base_path)

                # افزودن واترمارک
                out_path = tempfile.mktemp(suffix=".jpg")
                apply_watermark(base_path, wm_path, out_path)
                processed.append(out_path)

                # پاکسازی فایل موقت تصویر اصلی
                os.unlink(base_path)
            except Exception as e:
                print(f"[PROCESS ERROR] photo {i}: {e}")
                continue

        if not processed:
            bot.send_message(chat_id, "❌ همه تصاویر پردازش نشدند، لطفاً دوباره تلاش کنید.")
            return

        # ارسال گروهی، حداکثر 10 تصویر در هر گروه (محدودیت Bot API)
        for i in range(0, len(processed), 10):
            batch = processed[i:i+10]
            # توجه: نام متد و فرمت پارامترهای radvinsplus باید بر اساس مستندات رسمی تأیید شود
            # در زیر با مراجعه به قالب استاندارد Bot API نوشته شده است
            media = [{"type": "photo", "media": open(p, "rb")} for p in batch]
            try:
                # ⚠️ اینجا نیاز به تأیید نام متد radvinsplus دارد
                bot.send_media_group(chat_id, media)
            except Exception as e:
                print(f"[SEND ERROR] {e}")
                bot.send_message(chat_id, f"خطا در ارسال گروه {i//10+1}: {e}")

        bot.send_message(chat_id, f"✅ پردازش کامل شد، مجموعاً {len(processed)} تصویر ارسال شد.")

    finally:
        # پاکسازی فایل‌های موقت
        for p in processed:
            try: os.unlink(p)
            except: pass
        try: os.unlink(wm_path)
        except: pass
        # بازنشانی وضعیت
        user_sessions.pop(chat_id, None)

bot.run_polling()