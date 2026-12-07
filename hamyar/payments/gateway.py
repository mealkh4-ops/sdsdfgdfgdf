from irgateway.zarinpal import ZarinpalClient
from irgateway.zarinpal.enums import Environment
import config

# در محیط واقعی از PRODUCTION استفاده کنید
client = ZarinpalClient(
    merchant_id=config.ZARINPAL_MERCHANT_ID,
    environment=Environment.SANDBOX,
    config=None
)

def create_payment(amount_toman, description, callback_url):
    """ایجاد لینک پرداخت"""
    try:
        payment = client.request(
            amount=amount_toman * 10,  # تبدیل تومان به ریال (بسته به تنظیمات irgateway)
            callback_url=callback_url,
            description=description
        )
        return {
            "success": True,
            "url": payment.payment_url,
            "authority": payment.authority
        }
    except Exception as e:
        return {"success": False, "error": str(e)}

def verify_payment(authority, amount_toman):
    """تأیید پرداخت پس از بازگشت کاربر"""
    try:
        verification = client.verify(
            authority=authority,
            amount=amount_toman * 10
        )
        if verification.is_success:
            return {"success": True, "ref_id": verification.ref_id}
        return {"success": False, "error": "Payment not verified"}
    except Exception as e:
        return {"success": False, "error": str(e)}
