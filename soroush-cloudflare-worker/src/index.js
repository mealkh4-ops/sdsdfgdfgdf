import { Jimp } from "jimp";

const MAX_PHOTOS = 20;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const sessions = new Map(); // Volatile by design: no database/storage.

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function apiBase(env) {
  if (!env.SOROUSH_BOT_TOKEN) throw new Error("SOROUSH_BOT_TOKEN is not configured");
  return `https://api.splus.ir/bot${env.SOROUSH_BOT_TOKEN}`;
}

async function api(env, method, payload) {
  const response = await fetch(`${apiBase(env)}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await response.json();
  if (!response.ok || data.ok === false) throw new Error(`${method}: ${JSON.stringify(data)}`);
  return data.result;
}

async function sendMessage(env, chatId, text) {
  return api(env, "sendMessage", { chat_id: chatId, text });
}

async function getFileBytes(env, fileId) {
  const file = await api(env, "getFile", { file_id: fileId });
  if (!file?.file_path) throw new Error("پاسخ getFile فاقد file_path است.");
  const response = await fetch(`https://api.splus.ir/file/bot${env.SOROUSH_BOT_TOKEN}/${file.file_path}`);
  if (!response.ok) throw new Error(`دانلود فایل ناموفق بود: HTTP ${response.status}`);
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength > MAX_FILE_BYTES) throw new Error("حجم هر تصویر باید حداکثر ۱۰ مگابایت باشد.");
  return bytes;
}

async function sendPhoto(env, chatId, bytes, filename) {
  const form = new FormData();
  form.set("chat_id", String(chatId));
  form.set("photo", new Blob([bytes], { type: "image/jpeg" }), filename);
  const response = await fetch(`${apiBase(env)}/sendPhoto`, { method: "POST", body: form });
  const data = await response.json();
  if (!response.ok || data.ok === false) throw new Error(`sendPhoto: ${JSON.stringify(data)}`);
  return data.result;
}

async function processImage(baseBytes, watermarkBytes, mode) {
  const base = await Jimp.read(baseBytes);
  const watermark = await Jimp.read(watermarkBytes);

  if (mode === "wm_filter") {
    base.contrast(0.10);
    base.color([{ apply: "saturate", params: [16] }]);
    base.brightness(0.10);
  }

  if (mode === "wm_fit") {
    // Option 3: scale the whole watermark to the largest size that fits
    // inside the photo. Keep its aspect ratio, never crop/stretch it, center it,
    // and apply no additional transparency (100% source opacity).
    const fitScale = Math.min(
      base.bitmap.width / watermark.bitmap.width,
      base.bitmap.height / watermark.bitmap.height
    );
    const fitWidth = Math.max(1, Math.round(watermark.bitmap.width * fitScale));
    const fitHeight = Math.max(1, Math.round(watermark.bitmap.height * fitScale));
    watermark.resize({ w: fitWidth, h: fitHeight });
    const x = Math.round((base.bitmap.width - watermark.bitmap.width) / 2);
    const y = Math.round((base.bitmap.height - watermark.bitmap.height) / 2);
    base.composite(watermark, x, y, { mode: Jimp.BLEND_SOURCE_OVER, opacitySource: 1 });
  } else {
    const targetWidth = Math.max(1, Math.round(base.bitmap.width * 0.12));
    watermark.resize({ w: targetWidth });
    const x = Math.floor((base.bitmap.width - watermark.bitmap.width) / 2);
    const y = Math.max(0, base.bitmap.height - watermark.bitmap.height - Math.floor(base.bitmap.height * 0.03));
    base.composite(watermark, x, y);
  }

  return base.getBuffer("image/jpeg", { quality: 92 });
}

const MENU_TEXT =
  "لطفاً حالت پردازش را انتخاب کنید:\\n\\n" +
  "1️⃣ فقط واترمارک (بدون تغییر رنگ و نور)\\n" +
  "2️⃣ واترمارک + فیلتر (کنتراست +۱۰٪، اشباع +۱۵٪، روشنایی +۱۰٪)\\n" +
  "3️⃣ واترمارک تمام‌تصویر (لوگو کامل و Fit، شفافیت ۱۰۰٪)\\n\\n" +
  "عدد ۱، ۲ یا ۳ را بفرستید.";

function extractFileId(message) {
  if (Array.isArray(message.photo) && message.photo.length) {
    return message.photo[message.photo.length - 1].file_id;
  }
  if (message.document?.file_id) return message.document.file_id;
  return null;
}

async function processAndSend(env, chatId, session) {
  try {
    await sendMessage(env, chatId, `⏳ پردازش ${session.photos.length} تصویر شروع شد...`);
    const watermarkBytes = await getFileBytes(env, session.watermark);
    let sent = 0;
    for (const fileId of session.photos) {
      try {
        const original = await getFileBytes(env, fileId);
        const output = await processImage(original, watermarkBytes, session.mode);
        await sendPhoto(env, chatId, output, `watermarked-${sent + 1}.jpg`);
        sent++;
      } catch (error) {
        console.error("IMAGE_PROCESS_ERROR", error);
      }
    }
    await sendMessage(env, chatId, sent
      ? `✅ پردازش تمام شد؛ ${sent} تصویر ارسال شد.`
      : "❌ هیچ تصویری پردازش و ارسال نشد. لطفاً فرمت و حجم فایل‌ها را بررسی کنید.");
  } catch (error) {
    console.error("PROCESS_BATCH_ERROR", error);
    await sendMessage(env, chatId, "❌ هنگام پردازش خطایی رخ داد. لطفاً دوباره تلاش کنید.");
  } finally {
    sessions.delete(chatId);
  }
}

async function handleMessage(env, message, ctx) {
  if (!message?.chat?.id) return;
  const chatId = message.chat.id;
  const text = (message.text || "").trim();

  if (text === "/start") {
    sessions.set(chatId, { photos: [], watermark: null, step: "choose_mode", mode: null });
    await sendMessage(env, chatId, "سلام! 👋\n\n" + MENU_TEXT);
    return;
  }

  const session = sessions.get(chatId);
  if (!session) {
    await sendMessage(env, chatId, "لطفاً ابتدا /start را بفرستید.");
    return;
  }

  if (session.step === "choose_mode") {
    // Accept plain digits as well as keycap emoji such as 3️⃣.
    const choice = text.replace(/[\uFE0E\uFE0F\u20E3]/g, "").trim();
    if (choice === "1" || choice === "۱") {
      session.mode = "wm_only";
      session.step = "collecting";
      await sendMessage(env, chatId, "✅ حالت فقط واترمارک انتخاب شد.\\n\\n📸 تصاویر را ارسال کنید. پس از اتمام، ✅ را بفرستید.");
    } else if (choice === "2" || choice === "۲") {
      session.mode = "wm_filter";
      session.step = "collecting";
      await sendMessage(env, chatId, "✅ حالت واترمارک + فیلتر انتخاب شد.\\n\\n📸 تصاویر را ارسال کنید. پس از اتمام، ✅ را بفرستید.");
    } else if (choice === "3" || choice === "۳") {
      session.mode = "wm_fit";
      session.step = "collecting";
      await sendMessage(env, chatId, "✅ حالت واترمارک تمام‌تصویر انتخاب شد.\\n\\n📸 تصاویر را ارسال کنید. پس از اتمام، ✅ را بفرستید.");
    } else {
      await sendMessage(env, chatId, "⚠️ فقط عدد ۱، ۲ یا ۳ را بفرستید.\\n\\n" + MENU_TEXT);
    }
    return;
  }

  if (session.step === "collecting" && text === "✅") {
    if (!session.photos.length) {
      await sendMessage(env, chatId, "هنوز تصویری ارسال نکرده‌اید.");
      return;
    }
    session.step = "waiting_wm";
    await sendMessage(env, chatId, "✅ دریافت شد. لطفاً فایل PNG واترمارک را به‌صورت فایل ارسال کنید.");
    return;
  }

  if (session.step === "waiting_wm" && message.document) {
    const mime = message.document.mime_type || "";
    const name = message.document.file_name || "";
    if (mime !== "image/png" && !name.toLowerCase().endsWith(".png")) {
      await sendMessage(env, chatId, "⚠️ واترمارک باید فایل PNG باشد.");
      return;
    }
    session.watermark = message.document.file_id;
    session.step = "processing";
    ctx.waitUntil(processAndSend(env, chatId, session));
    return;
  }

  if (session.step === "collecting") {
    const fileId = extractFileId(message);
    if (fileId) {
      if (message.document && !(message.document.mime_type || "").startsWith("image/")) {
        await sendMessage(env, chatId, "⚠️ لطفاً فایل تصویری ارسال کنید.");
        return;
      }
      if (session.photos.length >= MAX_PHOTOS) {
        await sendMessage(env, chatId, `حداکثر ${MAX_PHOTOS} تصویر در هر نوبت مجاز است.`);
        return;
      }
      session.photos.push(fileId);
      await sendMessage(env, chatId, `دریافت شد (${session.photos.length} تصویر)`);
      return;
    }
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
      return new Response("Soroush watermark bot is running", { status: 200 });
    }

    const expectedPath = `/webhook/${env.WEBHOOK_SECRET || ""}`;
    if (request.method !== "POST" || url.pathname !== expectedPath) {
      return new Response("Not found", { status: 404 });
    }

    let update;
    try {
      update = await request.json();
    } catch {
      return json({ ok: false, error: "Invalid JSON" }, 400);
    }

    try {
      if (update.message) await handleMessage(env, update.message, ctx);
      return json({ ok: true });
    } catch (error) {
      console.error("WEBHOOK_ERROR", error);
      return json({ ok: false }, 200);
    }
  },
};
