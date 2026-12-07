from database import get_user, save_user, check_subscription, get_remaining_quota, consume_quota
import config

async def user_middleware(update, context):
    """ذخیره کاربر و بررسی مسدود بودن"""
    if not update.message:
        return True
    
    chat = update.message.chat
    save_user(chat.id, chat.first_name or "", chat.username or "")
    
    user = get_user(chat.id)
    if user and user[3] == 1:  # is_blocked
        await update.message.reply_text("⛔ شما از ربات مسدود شده‌اید.")
        return False
    
    return True

def can_use_feature(chat_id):
    """بررسی اینکه آیا کاربر می‌تواند از ویژگی‌ها استفاده کند یا خیر"""
    if check_subscription(chat_id):
        return True, "unlimited"
    
    remaining = get_remaining_quota(chat_id, config.FREE_LIMIT)
    if remaining > 0:
        return True, remaining
    return False, 0
