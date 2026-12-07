from services.image_tools import compress_image, images_to_pdf, generate_qr
from services.pdf_tools import merge_pdfs
from middlewares import can_use_feature
from database import consume_quota
import tempfile, os

async def handle_photo(update, context):
    """دریافت عکس و پیشنهاد عملیات"""
    chat_id = update.message.chat_id
    allowed, remaining = can_use_feature(chat_id)
    if not allowed:
        await update.message.reply_text("⛔ سهمیه رایگان شما تمام شده است. لطفاً اشتراک تهیه کنید.")
        return
    
    # ذخیره عکس در پوشه موقت
    photo = update.message.photo[-1]  # بزرگترین سایز
    file = await context.bot.get_file(photo.file_id)
    
    with tempfile.TemporaryDirectory() as tmpdir:
        input_path = os.path.join(tmpdir, "input.jpg")
        await file.download_to_drive(input_path)
        
        # به عنوان مثال: فشرده‌سازی
        output_path = os.path.join(tmpdir, "compressed.jpg")
        compress_image(input_path, output_path, quality=50)
        
        # ارسال خروجی
        with open(output_path, "rb") as f:
            await update.message.reply_photo(f, caption="✅ عکس فشرده شد.")
        
        consume_quota(chat_id)
        await update.message.reply_text(f"🔋 سهمیه باقی‌مانده: {remaining - 1}")

async def handle_text(update, context):
    """پاسخ به دستورات متنی"""
    text = update.message.text.strip()
    chat_id = update.message.chat_id
    
    if text == "قیمت":
        await update.message.reply_text("💰 قیمت‌ها: (منطق قبلی شما را اینجا قرار دهید)")
    elif text.startswith("http"):
        await update.message.reply_text("🔗 لینک دریافت شد. (منطق QR Code یا پردازش لینک)")
    else:
        await update.message.reply_text("متوجه نشدم. لطفاً عکس بفرستید یا از منو استفاده کنید.")
