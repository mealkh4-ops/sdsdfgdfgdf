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

async function api(env, method, payload, signal) {
  const response = await fetch(`${apiBase(env)}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    ...(signal ? { signal } : {}),
  });
  const data = await response.json();
  if (!response.ok || data.ok === false) throw new Error(`${method}: ${JSON.stringify(data)}`);
  return data.result;
}

async function sendMessage(env, chatId, text, replyToMessageId, signal) {
  const payload = { chat_id: chatId, text };
  if (replyToMessageId != null) payload.reply_to_message_id = replyToMessageId;
  return api(env, "sendMessage", payload, signal);
}

async function getFileBytes(env, fileId, signal) {
  const file = await api(env, "getFile", { file_id: fileId }, signal);
  if (!file?.file_path) throw new Error("پاسخ getFile فاقد file_path است.");
  const response = await fetch(`https://api.splus.ir/file/bot${env.SOROUSH_BOT_TOKEN}/${file.file_path}`, signal ? { signal } : {});
  if (!response.ok) throw new Error(`دانلود فایل ناموفق بود: HTTP ${response.status}`);
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength > MAX_FILE_BYTES) throw new Error("حجم هر تصویر باید حداکثر ۱۰ مگابایت باشد.");
  return bytes;
}

async function sendPhoto(env, chatId, bytes, filename, signal) {
  const form = new FormData();
  form.set("chat_id", String(chatId));
  form.set("photo", new Blob([bytes], { type: "image/jpeg" }), filename);
  const response = await fetch(`${apiBase(env)}/sendPhoto`, { method: "POST", body: form, ...(signal ? { signal } : {}) });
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

function isCancelled(chatId, session) {
  return session.cancelled || sessions.get(chatId) !== session || session.controller?.signal.aborted;
}

async function processAndSend(env, chatId, session) {
  const signal = session.controller.signal;
  const ensureActive = () => {
    if (isCancelled(chatId, session)) {
      const error = new Error("PROCESS_CANCELLED");
      error.cancelled = true;
      throw error;
    }
  };

  try {
    ensureActive();
    await sendMessage(env, chatId, `⏳ پردازش ${session.photos.length} تصویر شروع شد...`, session.watermarkMessageId, signal);
    ensureActive();

    const watermarkBytes = await getFileBytes(env, session.watermark, signal);
    ensureActive();

    let sent = 0;
    let failed = 0;
    for (let i = 0; i < session.photos.length; i++) {
      ensureActive();
      const photo = session.photos[i];
      try {
        const original = await getFileBytes(env, photo.fileId, signal);
        ensureActive();
        const output = await processImage(original, watermarkBytes, session.mode);
        ensureActive();
        await sendPhoto(env, chatId, output, `watermarked-${i + 1}.jpg`, signal);
        sent++;
      } catch (error) {
        if (isCancelled(chatId, session) || error?.name === "AbortError" || error?.cancelled) throw error;
        failed++;
        console.error("IMAGE_PROCESS_ERROR", error);
        // Report each failed image as a reply to the user's original image message.
        try {
          await sendMessage(
            env,
            chatId,
            `❌ پردازش این تصویر انجام نشد.\nعلت: ${String(error?.message || "خطای نامشخص").slice(0, 250)}`,
            photo.messageId,
            signal
          );
        } catch (notifyError) {
          if (isCancelled(chatId, session)) throw notifyError;
          console.error("IMAGE_ERROR_NOTIFY_FAILED", notifyError);
        }
      }
    }

    ensureActive();
    const summary = `✅ پردازش تمام شد.\nموفق: ${sent} تصویر\nناموفق: ${failed} تصویر`;
    await sendMessage(env, chatId, summary, session.watermarkMessageId, signal);
  } catch (error) {
    if (isCancelled(chatId, session) || error?.name === "AbortError" || error?.cancelled) {
      console.log("PROCESS_CANCELLED", chatId);
      return;
    }
    console.error("PROCESS_BATCH_ERROR", error);
    try {
      await sendMessage(
        env,
        chatId,
        `❌ این پردازش انجام نشد.\nعلت: ${String(error?.message || "خطای نامشخص").slice(0, 300)}\nلطفاً دوباره تلاش کنید.`,
        session.watermarkMessageId
      );
    } catch (notifyError) {
      console.error("PROCESS_ERROR_NOTIFY_FAILED", notifyError);
    }
  } finally {
    // An older cancelled job must never delete a newer /start session.
    if (sessions.get(chatId) === session) sessions.delete(chatId);
  }
}

async function handleMessage(env, message, ctx) {
  if (!message?.chat?.id) return;
  const chatId = message.chat.id;
  const text = (message.text || "").trim();

  if (text === "/start") {
    const previous = sessions.get(chatId);
    if (previous) {
      previous.cancelled = true;
      previous.controller?.abort();
    }
    sessions.set(chatId, {
      photos: [], watermark: null, step: "choose_mode", mode: null,
      cancelled: false, controller: null,
    });
    await sendMessage(env, chatId, "🛑 پردازش قبلی لغو شد و همه مراحل از نو شروع شدند.\n\nسلام! 👋\n\n" + MENU_TEXT);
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
    session.watermarkMessageId = message.message_id;
    session.step = "processing";
    session.cancelled = false;
    session.controller = new AbortController();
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
      session.photos.push({ fileId, messageId: message.message_id });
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
      if (update.message?.chat?.id) {
        try {
          await sendMessage(
            env,
            update.message.chat.id,
            `❌ درخواست انجام نشد.\nعلت: ${String(error?.message || "خطای نامشخص").slice(0, 300)}`,
            update.message.message_id
          );
        } catch (notifyError) {
          console.error("WEBHOOK_ERROR_NOTIFY_FAILED", notifyError);
        }
      }
      return json({ ok: true });
    }
  },
};
