import threading
import os
from flask import Flask
from soroush_bot import Application, CommandHandler, MessageHandler, filters
import config
from database import init_db
from handlers.start import start
from handlers.menu import handle_photo, handle_text

# ایجاد برنامه Flask برای پاسخ به health check های Render
web_app = Flask(__name__)

@web_app.route('/')
@web_app.route('/health')
def health():
    return "FileYar bot is running", 200

def run_bot():
    """اجرای ربات سروش در یک رشته جداگانه"""
    app = Application(config.BOT_TOKEN)
    app.add_handler(CommandHandler("start", start))
    app.add_handler(MessageHandler(filters.PHOTO, handle_photo))
    app.add_handler(MessageHandler(filters.TEXT & ~filters.COMMAND, handle_text))
    print("🤖 FileYar bot polling started...")
    app.run_polling()

if __name__ == "__main__":
    init_db()

    # اجرای ربات در یک رشته پس‌زمینه
    bot_thread = threading.Thread(target=run_bot, daemon=True)
    bot_thread.start()

    # اجرای سرویس وب، پورت را از متغیر محیطی Render بگیرید
    port = int(os.environ.get("PORT", 10000))
    web_app.run(host="0.0.0.0", port=port)
