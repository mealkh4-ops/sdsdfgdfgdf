
const API = "https://api.splus.ir/bot";
const FASTSAVER = "https://api.fastsaver.io/v1/fetch";

const MAX_YOUTUBE_DURATION = 20 * 60;
const MAX_VIDEO = 50 * 1024 * 1024;
const MAX_PHOTO = 10 * 1024 * 1024;
const FREE_LIMIT = 20;

const USERS = new Map();
const QUOTAS = new Map();
const ACTIVITY = new Map();
const MESSAGE_LOGS = new Map();
const SEEN_UPDATES = new Map();

const UPDATE_TTL_MS = 10 * 60 * 1000;

const BTN_PRICES = "💰 نرخ دلار و طلا";
const BTN_CREATOR = "👨‍💻 اطلاعات سازنده";
const BTN_BACK = "🔙 بازگشت به منو";

const MAIN_MENU = {
  keyboard: [
    [{ text: BTN_PRICES }],
    [{ text: BTN_CREATOR }]
  ],
  resize_keyboard: true,
  one_time_keyboard: false
};

// --------------------------------------------------
// General helpers
// --------------------------------------------------

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8"
    }
  });
}

function text(data, status = 200) {
  return new Response(data, {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8"
    }
  });
}

function tehranDate() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tehran",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date());
}

function tehranDateTime() {
  return new Intl.DateTimeFormat("fa-IR", {
    timeZone: "Asia/Tehran",
    dateStyle: "full",
    timeStyle: "medium"
  }).format(new Date());
}

function greeting() {
  const h = Number(
    new Intl.DateTimeFormat("en-US", {
      timeZone: "Asia/Tehran",
      hour: "2-digit",
      hourCycle: "h23"
    }).format(new Date())
  );

  if (h >= 5 && h < 12) return "صبح بخیر";
  if (h >= 12 && h < 17) return "ظهر بخیر";
  if (h >= 17 && h < 21) return "عصر بخیر";
  return "شب بخیر";
}

function claimUpdate(update, message) {
  const now = Date.now();

  for (const [key, expiresAt] of SEEN_UPDATES) {
    if (expiresAt <= now) {
      SEEN_UPDATES.delete(key);
    }
  }

  const identity = update?.update_id != null
    ? `update:${update.update_id}`
    : `message:${message?.chat?.id}:${message?.message_id}`;

  if (SEEN_UPDATES.has(identity)) return false;

  SEEN_UPDATES.set(identity, now + UPDATE_TTL_MS);

  while (SEEN_UPDATES.size > 2000) {
    SEEN_UPDATES.delete(SEEN_UPDATES.keys().next().value);
  }

  return true;
}

function timeoutSignal(ms) {
  return AbortSignal.timeout(ms);
}

// --------------------------------------------------
// URL helpers
// --------------------------------------------------

function normalizeInstagram(link) {
  return link.trim()
    .replace(/[.,!?،؛)\]}>\"']+$/g, "")
    .split("?")[0]
    .split("#")[0]
    .replace(/^(?!https?:\/\/)/i, "https://");
}

function extractInstagramLinks(value) {
  const re =
    /(?:https?:\/\/)?(?:www\.)?instagram\.com\/(?:reel|reels|p|tv|stories)\/[^\s<>"']+/ig;

  return [
    ...new Set(
      [...(value || "").matchAll(re)]
        .map(m => normalizeInstagram(m[0]))
    )
  ];
}

function isInstagram(value) {
  return /(?:https?:\/\/)?(?:www\.)?instagram\.com\/(?:reel|reels|p|tv|stories)\//i
    .test(value || "");
}

function extractYouTubeUrl(value) {
  // Accept links with or without a scheme and any order of watch query params.
  const candidates = String(value || '').match(
    /(?:https?:\/\/)?(?:(?:www|m|music)\.)?youtube\.com\/[^\s<>"']+|(?:https?:\/\/)?(?:www\.)?youtu\.be\/[^\s<>"']+/ig
  ) || [];

  for (const candidate of candidates) {
    const cleaned = candidate.replace(/[.,!?،؛)\]}>'"]+$/g, '');
    let parsed;
    try {
      parsed = new URL(/^https?:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`);
    } catch {
      continue;
    }

    const host = parsed.hostname.toLowerCase();
    if (!['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be', 'www.youtu.be'].includes(host)) continue;

    let videoId = '';
    if (host.includes('youtu.be')) {
      videoId = parsed.pathname.split('/').filter(Boolean)[0] || '';
    } else if (parsed.pathname === '/watch') {
      videoId = parsed.searchParams.get('v') || '';
    } else {
      const parts = parsed.pathname.split('/').filter(Boolean);
      if (['shorts', 'live', 'embed', 'v'].includes(parts[0])) videoId = parts[1] || '';
    }

    if (/^[\w-]{6,}$/.test(videoId)) return parsed.toString();
  }
  return null;
}

// --------------------------------------------------
// Soroush Plus API
// --------------------------------------------------

async function splus(env, method, params = {}) {
  const response = await fetch(
    `${API}${env.BOT_TOKEN}/${method}`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json"
      },
      body: JSON.stringify(params),
      signal: timeoutSignal(30000)
    }
  );

  const body = await response.json().catch(() => ({}));

  if (!response.ok) {
    return {
      ok: false,
      description: `HTTP ${response.status}`,
      ...body
    };
  }

  return body;
}

async function send(
  env,
  chat_id,
  message,
  reply_to_message_id = null,
  reply_markup = null
) {
  const params = {
    chat_id,
    text: String(message)
  };

  if (reply_to_message_id) {
    params.reply_to_message_id = reply_to_message_id;
  }

  if (reply_markup) {
    params.reply_markup = reply_markup;
  }

  return splus(env, "sendMessage", params);
}

async function deleteMessage(env, chat_id, message_id) {
  return splus(env, "deleteMessage", {
    chat_id,
    message_id
  });
}

// --------------------------------------------------
// User and quota management
// --------------------------------------------------

async function ensureUser(env, chat) {
  const id = String(chat.id);
  const old = USERS.get(id);

  USERS.set(id, {
    chat_id: id,
    first_name: chat.first_name || old?.first_name || "",
    username: chat.username || old?.username || "",
    is_blocked: old?.is_blocked || false,
    created_at: old?.created_at || new Date().toISOString()
  });

  return !old;
}

async function userBlocked(env, id) {
  return !!USERS.get(String(id))?.is_blocked;
}

function quotaKey(id) {
  return `${String(id)}:${tehranDate()}`;
}

async function quotaUsed(env, id) {
  return QUOTAS.get(quotaKey(id)) || 0;
}

async function consumeQuota(env, id) {
  const key = quotaKey(id);
  const used = QUOTAS.get(key) || 0;

  if (used >= FREE_LIMIT) return false;

  QUOTAS.set(key, used + 1);
  return true;
}

async function refundQuota(env, id) {
  const key = quotaKey(id);

  QUOTAS.set(
    key,
    Math.max(0, (QUOTAS.get(key) || 0) - 1)
  );
}

async function remaining(env, id) {
  return Math.max(
    0,
    FREE_LIMIT - await quotaUsed(env, id)
  );
}

async function logMessage(env, id, value) {
  const key = String(id);
  const list = MESSAGE_LOGS.get(key) || [];

  list.unshift({
    message_text: String(value || "").slice(0, 500),
    created_at: new Date().toISOString()
  });

  MESSAGE_LOGS.set(key, list.slice(0, 100));
}

function logActivity(id, url) {
  const key = String(id);
  const list = ACTIVITY.get(key) || [];

  list.unshift({
    url,
    created_at: new Date().toISOString()
  });

  ACTIVITY.set(key, list.slice(0, 100));
}

// --------------------------------------------------
// Prices
// --------------------------------------------------

async function prices() {
  try {
    const response = await fetch(
      "https://call1.tgju.org/ajax.json",
      {
        headers: {
          "user-agent": "Mozilla/5.0"
        },
        signal: timeoutSignal(15000)
      }
    );

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    const current = (await response.json()).current || {};

    const find = (...keys) => {
      for (const key of keys) {
        if (current[key]?.p && current[key].p !== "0") {
          return current[key].p;
        }
      }
      return "—";
    };

    return `💰 قیمت‌های لحظه‌ای
───────────────
💵 دلار: ${find("price_dollar_rl", "dollar_rl")} ریال
───────────────
🥇 گرم طلا: ${find("geram18")} ریال
🪙 سکه: ${find("sekke_emami", "sekee")} ریال
🪙 نیم: ${find("sekke_nim", "nim")} ریال
🪙 ربع: ${find("sekke_rob", "rob")} ریال
───────────────
🕐 ${tehranDateTime()}`;

  } catch (error) {
    console.log("PRICE_ERROR", String(error));
    return "⚠️ دریافت قیمت‌ها در حال حاضر امکان‌پذیر نیست.";
  }
}

// --------------------------------------------------
// FastSaver Instagram
// --------------------------------------------------

async function fetchFastSaver(env, url) {
  if (!env.FASTSAVER_API_KEY) {
    throw new Error("کلید FastSaver تنظیم نشده است.");
  }

  const response = await fetch(
    `${FASTSAVER}?url=${encodeURIComponent(url)}`,
    {
      headers: {
        "X-Api-Key": env.FASTSAVER_API_KEY
      },
      signal: timeoutSignal(90000)
    }
  );

  const body = await response.json().catch(() => ({}));

  if (!response.ok || !body.ok) {
    throw new Error(
      body.detail ||
      body.error ||
      body.message ||
      `FastSaver HTTP ${response.status}`
    );
  }

  return body;
}

function classify(data) {
  const general = data.caption || data.title || "";

  if (data.type === "album") {
    return (data.items || [])
      .filter(item => item.download_url)
      .map((item, index) => ({
        url: item.download_url,
        type: item.type || "video",
        caption: item.caption || (index === 0 ? general : "")
      }));
  }

  if (data.download_url) {
    return [{
      url: data.download_url,
      type:
        data.type === "image" || data.type === "photo"
          ? "image"
          : "video",
      caption: general
    }];
  }

  return [];
}

// --------------------------------------------------
// Media upload
// --------------------------------------------------

async function downloadMedia(url, limit, kind) {
  const response = await fetch(url, {
    headers: {
      "user-agent": "Mozilla/5.0"
    },
    signal: timeoutSignal(120000)
  });

  if (!response.ok) {
    throw new Error(`خطای دریافت فایل: HTTP ${response.status}`);
  }

  const contentType = (
    response.headers.get("content-type") || ""
  ).toLowerCase();

  const declaredSize = Number(
    response.headers.get("content-length") || 0
  );

  if (declaredSize > limit) {
    throw new Error(`حجم ${kind} بیشتر از حد مجاز است.`);
  }

  const bytes = await response.arrayBuffer();

  if (!bytes.byteLength) {
    throw new Error(`فایل ${kind} خالی است.`);
  }

  if (bytes.byteLength > limit) {
    throw new Error(`حجم ${kind} بیشتر از حد مجاز است.`);
  }

  return {
    bytes,
    contentType
  };
}

async function uploadMedia(env, chatId, bytes, item, replyId, contentType) {
  const video = item.type === "video";
  const kind = video ? "ویدیو" : "تصویر";

  const validType = video
    ? contentType.startsWith("video/")
    : contentType.startsWith("image/");

  const mime = validType
    ? contentType.split(";")[0]
    : (video ? "video/mp4" : "image/jpeg");

  const form = new FormData();

  form.set("chat_id", String(chatId));

  if (item.caption) {
    form.set("caption", String(item.caption).slice(0, 1000));
  }

  if (replyId) {
    form.set("reply_to_message_id", String(replyId));
  }

  form.set(
    video ? "video" : "photo",
    new File(
      [bytes],
      video ? "video.mp4" : "photo.jpg",
      { type: mime }
    )
  );

  const response = await fetch(
    `${API}${env.BOT_TOKEN}/${video ? "sendVideo" : "sendPhoto"}`,
    {
      method: "POST",
      body: form,
      signal: timeoutSignal(120000)
    }
  );

  const result = await response.json().catch(() => ({}));

  if (!response.ok || !result.ok) {
    throw new Error(
      result.description || `ارسال ${kind} ناموفق بود.`
    );
  }

  return result;
}

async function sendMedia(env, chatId, item, replyId) {
  const video = item.type === "video";
  const limit = video ? MAX_VIDEO : MAX_PHOTO;
  const kind = video ? "ویدیو" : "تصویر";

  const downloaded = await downloadMedia(
    item.url,
    limit,
    kind
  );

  return uploadMedia(
    env,
    chatId,
    downloaded.bytes,
    item,
    replyId,
    downloaded.contentType
  );
}

// --------------------------------------------------
// Instagram processing
// --------------------------------------------------

async function processInstagram(env, chatId, url, messageId) {
  if (!(await consumeQuota(env, chatId))) {
    await send(
      env,
      chatId,
      `⛔ سهمیه دانلود امروز شما تمام شده است.

🔋 محدودیت روزانه: ${FREE_LIMIT} دانلود
🕛 سهمیه در ساعت ۰۰:۰۰ به وقت تهران شارژ می‌شود.`,
      messageId,
      MAIN_MENU
    );
    return;
  }

  let progressId = null;

  try {
    const progress = await send(
      env,
      chatId,
      "📥 در حال دریافت و ارسال محتوا...",
      messageId
    );

    progressId = progress?.result?.message_id || null;

    const data = await fetchFastSaver(env, url);
    const items = classify(data);

    if (!items.length) {
      throw new Error("محتوایی برای این لینک پیدا نشد.");
    }

    for (const item of items) {
      await sendMedia(env, chatId, item, messageId);
    }

    logActivity(chatId, url);

    await send(
      env,
      chatId,
      `✅ دریافت و ارسال محتوا با موفقیت انجام شد.

🔋 سهمیه باقی‌مانده امروز: ${await remaining(env, chatId)} از ${FREE_LIMIT}`,
      messageId,
      MAIN_MENU
    );

  } catch (error) {
    await refundQuota(env, chatId);

    console.log("INSTAGRAM_ERROR", String(error));

    await send(
      env,
      chatId,
      `⚠️ دریافت یا ارسال محتوا ناموفق بود.
${String(error.message || error).slice(0, 500)}

سهمیه دانلود شما کسر نشد.
🔁 لطفاً دوباره تلاش کنید.`,
      messageId,
      MAIN_MENU
    );

  } finally {
    if (progressId) {
      try {
        await deleteMessage(env, chatId, progressId);
      } catch (error) {
        console.log("DELETE_PROGRESS_ERROR", String(error));
      }
    }
  }
}

// --------------------------------------------------
// YouTube API
// --------------------------------------------------

async function fastSaverJson(response, label) {
  const raw = await response.text();
  const requestId = response.headers.get("x-request-id") ||
    response.headers.get("cf-ray") || "unknown";

  // Do not log API keys or request headers. The response body is truncated.
  console.log("FASTSAVER_RESPONSE", JSON.stringify({
    label,
    status: response.status,
    ok: response.ok,
    requestId,
    body: raw.slice(0, 2000)
  }));

  let body;
  try {
    body = raw ? JSON.parse(raw) : {};
  } catch {
    throw new Error(`${label}: پاسخ JSON معتبر نیست؛ HTTP ${response.status}`);
  }

  if (!response.ok || body.ok !== true) {
    const detail = body.detail || body.error || body.message || `HTTP ${response.status}`;
    throw new Error(`${label}: ${String(detail).slice(0, 350)} | HTTP ${response.status} | Request: ${requestId}`);
  }
  return body;
}

async function fastSaverYouTubeInfo(env, url) {
  if (!env.FASTSAVER_API_KEY) {
    throw new Error("کلید FASTSAVER_API_KEY تنظیم نشده است.");
  }
  const endpoint = `https://api.fastsaver.io/v1/youtube/info?url=${encodeURIComponent(url)}`;
  let response;
  try {
    response = await fetch(endpoint, {
      method: "GET",
      headers: {
        "X-Api-Key": env.FASTSAVER_API_KEY,
        "Accept": "application/json"
      },
      signal: AbortSignal.timeout(25000)
    });
  } catch (error) {
    if (error?.name === "TimeoutError" || error?.name === "AbortError") {
      throw new Error("مهلت پاسخ FastSaver برای بررسی اطلاعات ویدئو تمام شد؛ چند لحظه بعد دوباره تلاش کنید.");
    }
    throw new Error(`ارتباط با FastSaver برقرار نشد: ${error?.message || error}`);
  }
  return fastSaverJson(response, "خطای دریافت اطلاعات یوتیوب");
}

async function fastSaverYouTubeDownload(env, url, format) {
  if (!env.FASTSAVER_API_KEY) {
    throw new Error("کلید FASTSAVER_API_KEY تنظیم نشده است.");
  }
  let response;
  try {
    response = await fetch("https://api.fastsaver.io/v1/youtube/download", {
      method: "POST",
      headers: {
        "X-Api-Key": env.FASTSAVER_API_KEY,
        "Content-Type": "application/json",
        "Accept": "application/json"
      },
      body: JSON.stringify({ url, format }),
      signal: AbortSignal.timeout(29000)
    });
  } catch (error) {
    if (error?.name === "TimeoutError" || error?.name === "AbortError") {
      throw new Error("مهلت آماده‌سازی فایل در FastSaver تمام شد؛ دوباره تلاش کنید.");
    }
    throw new Error(`ارتباط دانلود با FastSaver ناموفق بود: ${error?.message || error}`);
  }
  return fastSaverJson(response, "خطای دانلود از FastSaver");
}
// --------------------------------------------------
// YouTube format helpers
// --------------------------------------------------

function findYouTubeFormat(formats, quality) {
  if (!Array.isArray(formats)) return null;

  const targetHeight = Number(
    String(quality).match(/\d+/)?.[0]
  );

  if (!targetHeight) return null;

  for (const format of formats) {
    if (!format || typeof format !== "object") continue;

    const candidates = [
      format.quality,
      format.quality_label,
      format.qualityLabel,
      format.resolution,
      format.height,
      format.format,
      format.name
    ];

    const matches = candidates.some(value => {
      if (value == null) return false;

      const normalized = String(value).toLowerCase();

      if (normalized === `${targetHeight}p`) return true;

      const heightMatch = normalized.match(/(?:^|\D)(\d{3,4})p?(?:\D|$)/);

      return heightMatch &&
        Number(heightMatch[1]) === targetHeight;
    });

    if (matches) return format;
  }

  return null;
}

function parseFileSize(value) {
  if (value == null || value === "") return null;

  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0
      ? value
      : null;
  }

  const input = String(value)
    .trim()
    .replace(/,/g, "");

  const match = input.match(
    /^(\d+(?:\.\d+)?)\s*(bytes?|b|kb|kib|mb|mib|gb|gib)?$/i
  );

  if (!match) return null;

  const amount = Number(match[1]);
  const unit = (match[2] || "bytes").toLowerCase();

  if (!Number.isFinite(amount) || amount < 0) return null;

  const multipliers = {
    b: 1,
    byte: 1,
    bytes: 1,
    kb: 1000,
    kib: 1024,
    mb: 1000 ** 2,
    mib: 1024 ** 2,
    gb: 1000 ** 3,
    gib: 1024 ** 3
  };

  return amount * multipliers[unit];
}
// --------------------------------------------------
// YouTube processing
// --------------------------------------------------

function getYouTubeVideoId(url) {
  try {
    const parsed = new URL(url);
    if (parsed.hostname.includes("youtu.be")) {
      return parsed.pathname.split("/").filter(Boolean)[0] || "";
    }
    if (parsed.pathname === "/watch") return parsed.searchParams.get("v") || "";
    const parts = parsed.pathname.split("/").filter(Boolean);
    return ["shorts", "live", "embed", "v"].includes(parts[0]) ? (parts[1] || "") : "";
  } catch {
    return "";
  }
}

function youtubeQualityKeyboard(videoId, formats) {
  const available = [];
  for (const quality of ["720p", "480p"]) {
    const format = findYouTubeFormat(formats, quality);
    const size = parseFileSize(format?.filesize);
    if (format && (size === null || size <= MAX_VIDEO)) {
      available.push({
        text: quality === "720p" ? "🎬 کیفیت 720p" : "📱 کیفیت 480p",
        callback_data: `yt:${quality.slice(0, 3)}:${videoId}`
      });
    }
  }
  return available.length
    ? { inline_keyboard: [available] }
    : null;
}

async function prepareYouTube(env, chatId, url, messageId) {
  if (!env.FASTSAVER_API_KEY) {
    await send(env, chatId, "⚠️ کلید FASTSAVER_API_KEY در تنظیمات Worker ثبت نشده است.", messageId, MAIN_MENU);
    return;
  }

  if ((await quotaUsed(env, chatId)) >= FREE_LIMIT) {
    await send(env, chatId, `⛔ سهمیه دانلود امروز شما تمام شده است.\n\n🔋 محدودیت روزانه: ${FREE_LIMIT} دانلود\n🕛 سهمیه در ساعت ۰۰:۰۰ به وقت تهران شارژ می‌شود.`, messageId, MAIN_MENU);
    return;
  }

  let progressId = null;
  try {
    const progress = await send(env, chatId, "🔎 در حال بررسی مدت و کیفیت‌های ویدئو...", messageId);
    progressId = progress?.result?.message_id || null;

    const info = await fastSaverYouTubeInfo(env, url);
    if (info.is_post) throw new Error("این لینک پست انجمن یوتیوب است؛ فعلاً فقط ویدئوهای معمولی پشتیبانی می‌شوند.");

    const duration = Number(info.duration);
    if (!Number.isFinite(duration) || duration < 0) throw new Error("مدت‌زمان ویدئو از FastSaver دریافت نشد.");
    if (duration > MAX_YOUTUBE_DURATION) throw new Error("⛔ مدت ویدئو بیشتر از ۲۰ دقیقه است؛ دانلود انجام نمی‌شود.");

    const formats = Array.isArray(info.formats) ? info.formats : [];
    const videoId = getYouTubeVideoId(url);
    const keyboard = youtubeQualityKeyboard(videoId, formats);

    if (!videoId || !keyboard) {
      throw new Error("هیچ‌یک از کیفیت‌های ۷۲۰ یا ۴۸۰ با حجم مجاز (حداکثر ۵۰ مگابایت) در دسترس نیست.");
    }

    const f720 = findYouTubeFormat(formats, "720p");
    const f480 = findYouTubeFormat(formats, "480p");
    const sizeText = format => {
      const size = parseFileSize(format?.filesize);
      return size === null ? "حجم نامشخص" : `${(size / 1024 / 1024).toFixed(1)} مگابایت`;
    };

    await send(
      env,
      chatId,
      `🎬 ${String(info.title || "ویدئوی یوتیوب").slice(0, 250)}\n\nمدت: ${Math.floor(duration / 60)}:${String(Math.floor(duration % 60)).padStart(2, "0")}\n\nکیفیت موردنظر را انتخاب کنید:\n${f720 && keyboard.inline_keyboard[0].some(b => b.callback_data.startsWith("yt:720:")) ? `720p: ${sizeText(f720)}` : "720p: در دسترس نیست"}\n${f480 && keyboard.inline_keyboard[0].some(b => b.callback_data.startsWith("yt:480:")) ? `480p: ${sizeText(f480)}` : "480p: در دسترس نیست"}`,
      messageId,
      keyboard
    );
  } catch (error) {
    console.log("YOUTUBE_INFO_ERROR", String(error));
    await send(env, chatId, `⚠️ بررسی ویدئو ناموفق بود.\n\n${String(error.message || error).slice(0, 450)}`, messageId, MAIN_MENU);
  } finally {
    if (progressId) {
      try { await deleteMessage(env, chatId, progressId); }
      catch (error) { console.log("DELETE_PROGRESS_ERROR", String(error)); }
    }
  }
}

async function processSelectedYouTube(env, chatId, url, quality, messageId) {
  if (!env.FASTSAVER_API_KEY) {
    await send(env, chatId, "⚠️ کلید FASTSAVER_API_KEY تنظیم نشده است.", messageId, MAIN_MENU);
    return;
  }

  if (!(await consumeQuota(env, chatId))) {
    await send(env, chatId, `⛔ سهمیه دانلود امروز شما تمام شده است.\n\n🔋 محدودیت روزانه: ${FREE_LIMIT} دانلود`, messageId, MAIN_MENU);
    return;
  }

  let quotaRefunded = false;
  let progressId = null;
  const refundOnce = async () => {
    if (quotaRefunded) return;
    quotaRefunded = true;
    await refundQuota(env, chatId);
  };

  try {
    const progress = await send(env, chatId, `📥 در حال آماده‌سازی ویدئو با کیفیت ${quality}...`, messageId);
    progressId = progress?.result?.message_id || null;

    const info = await fastSaverYouTubeInfo(env, url);
    if (info.is_post) throw new Error("این لینک پست انجمن یوتیوب است و پشتیبانی نمی‌شود.");

    const duration = Number(info.duration);
    if (!Number.isFinite(duration) || duration < 0 || duration > MAX_YOUTUBE_DURATION) {
      throw new Error("مدت ویدئو معتبر نیست یا بیشتر از ۲۰ دقیقه است.");
    }

    const formats = Array.isArray(info.formats) ? info.formats : [];
    const formatInfo = findYouTubeFormat(formats, quality);
    if (!formatInfo) throw new Error(`کیفیت ${quality} دیگر در دسترس نیست.`);

    const knownSize = parseFileSize(formatInfo.filesize);
    if (knownSize !== null && knownSize > MAX_VIDEO) {
      throw new Error(`حجم کیفیت ${quality} بیشتر از ۵۰ مگابایت است.`);
    }

    const result = await fastSaverYouTubeDownload(env, url, quality);
    const actualDuration = Number(result.duration || duration);
    if (actualDuration > MAX_YOUTUBE_DURATION) throw new Error("مدت ویدئو بیشتر از ۲۰ دقیقه است.");
    if (!result.download_url) throw new Error("FastSaver لینک مستقیم فایل را برنگرداند.");

    const media = await downloadMedia(result.download_url, MAX_VIDEO, "ویدئو");
    await uploadMedia(
      env,
      chatId,
      media.bytes,
      { type: "video", caption: String(info.title || result.filename || `ویدئوی یوتیوب (${quality})`).slice(0, 900) },
      messageId,
      media.contentType
    );

    logActivity(chatId, url);
    await send(env, chatId, `✅ ویدئو با کیفیت ${quality} ارسال شد.\n\n🔋 سهمیه باقی‌مانده امروز: ${await remaining(env, chatId)} از ${FREE_LIMIT}`, messageId, MAIN_MENU);
  } catch (error) {
    await refundOnce();
    console.log("YOUTUBE_ERROR", String(error));
    await send(env, chatId, `⚠️ دریافت یا ارسال ویدئو ناموفق بود.\n\n${String(error.message || error).slice(0, 450)}\n\nسهمیه دانلود شما کسر نشد.`, messageId, MAIN_MENU);
  } finally {
    if (progressId) {
      try { await deleteMessage(env, chatId, progressId); }
      catch (error) { console.log("DELETE_PROGRESS_ERROR", String(error)); }
    }
  }
}

async function handleYouTubeCallback(env, callback) {
  const data = String(callback.data || "");
  const match = data.match(/^yt:(720|480):([\w-]{6,})$/);
  const chatId = callback.message?.chat?.id;
  const messageId = callback.message?.message_id;

  if (!match || chatId == null || messageId == null) {
    await splus(env, "answerCallbackQuery", { callback_query_id: callback.id, text: "درخواست نامعتبر است." });
    return;
  }

  const quality = `${match[1]}p`;
  const url = `https://www.youtube.com/watch?v=${match[2]}`;

  await splus(env, "answerCallbackQuery", {
    callback_query_id: callback.id,
    text: `کیفیت ${quality} انتخاب شد.`
  });

  // Remove the inline choices after the user has selected one.
  await splus(env, "editMessageReplyMarkup", {
    chat_id: chatId,
    message_id: messageId,
    reply_markup: { inline_keyboard: [] }
  }).catch(() => {});

  await processSelectedYouTube(env, chatId, url, quality, messageId);
}

// --------------------------------------------------
// Admin commands
// --------------------------------------------------

async function adminCommand(env, chatId, value, messageId) {
  if (value === "/users") {
    const users = [...USERS.values()].slice(-50);

    const lines = [
      "👥 کاربران حاضر در حافظه Worker",
      "───────────────",
      `تعداد فعلی: ${USERS.size}`
    ];

    for (const user of users) {
      lines.push(
        `${user.is_blocked ? "🚫" : "✅"} ${user.first_name || "بدون نام"} | ID: ${user.chat_id} | باقی‌مانده: ${await remaining(env, user.chat_id)}`
      );
    }

    await send(env, chatId, lines.join("\n"), messageId);
    return true;
  }

  if (value.startsWith("/block ") || value.startsWith("/unblock ")) {
    const [command, id] = value.split(/\s+/, 2);
    const user = USERS.get(id);

    if (!/^\d+$/.test(id || "")) {
      await send(env, chatId, "شناسه کاربر معتبر نیست.", messageId);
    } else if (!user) {
      await send(env, chatId, "⚠️ کاربر در حافظه فعلی پیدا نشد.", messageId);
    } else {
      user.is_blocked = command === "/block";
      await send(env, chatId, "✅ انجام شد.", messageId);
    }

    return true;
  }

  if (value.startsWith("/send ")) {
    const match = value.match(/^\/send\s+(\d+)\s+([\s\S]+)$/);

    if (!match) {
      await send(env, chatId, "فرمت: /send chatid متن پیام", messageId);
    } else {
      const result = await send(env, match[1], match[2]);

      await send(
        env,
        chatId,
        result.ok ? "✅ پیام ارسال شد." : "⚠️ ارسال ناموفق بود.",
        messageId
      );
    }

    return true;
  }

  if (value.startsWith("/all ")) {
    const body = value.slice(5).trim();

    if (!body) {
      await send(env, chatId, "فرمت: /all متن پیام", messageId);
      return true;
    }

    const users = [...USERS.values()]
      .filter(user => !user.is_blocked)
      .slice(0, 80);

    let ok = 0;
    let fail = 0;

    for (const user of users) {
      const result = await send(env, user.chat_id, body);

      if (result.ok) ok++;
      else fail++;
    }

    await send(
      env,
      chatId,
      `📤 ارسال همگانی

✅ موفق: ${ok}
⚠️ ناموفق: ${fail}`,
      messageId
    );

    return true;
  }

  if (value.startsWith("/factor ")) {
    const id = value.split(/\s+/)[1];

    if (!/^\d+$/.test(id || "")) {
      await send(env, chatId, "فرمت: /factor chatid", messageId);
      return true;
    }

    const activity = (ACTIVITY.get(id) || []).slice(0, 30);
    const messages = (MESSAGE_LOGS.get(id) || []).slice(0, 30);

    const lines = [
      `📊 فعالیت ثبت‌شده در حافظه فعلی کاربر ${id}`,
      "───────────────",
      `📥 دانلودها (${activity.length}):`,
      ...(activity.length
        ? activity.map(item => `• ${item.created_at} — ${item.url.slice(0, 60)}`)
        : ["• بدون دانلود"]),
      "───────────────",
      `✍️ پیام‌ها (${messages.length}):`,
      ...(messages.length
        ? messages.map(item => `• ${item.created_at} — ${item.message_text.slice(0, 60)}`)
        : ["• بدون پیام"])
    ];

    await send(
      env,
      chatId,
      lines.join("\n").slice(0, 3500),
      messageId
    );

    return true;
  }

  return false;
}

// --------------------------------------------------
// Main message handler
// --------------------------------------------------

async function handleMessage(env, message) {
  const chat = message.chat || {};
  const chatId = chat.id;
  const messageId = message.message_id;
  const value = (message.text || message.caption || "").trim();

  if (chatId == null || messageId == null || !value) {
    return;
  }

  const isNew = await ensureUser(env, chat);

  if (
    await userBlocked(env, chatId) &&
    String(chatId) !== String(env.ADMIN_ID)
  ) {
    await send(
      env,
      chatId,
      "⛔ دسترسی شما به ربات مسدود شده است.",
      messageId
    );
    return;
  }

  if (!value.startsWith("/")) {
    await logMessage(env, chatId, value);
  }

  if (String(chatId) === String(env.ADMIN_ID) && env.ADMIN_ID) {
    if (await adminCommand(env, chatId, value, messageId)) {
      return;
    }
  }

  const youtubeUrl = extractYouTubeUrl(value);

  if (youtubeUrl) {
    await prepareYouTube(env, chatId, youtubeUrl, messageId);
    return;
  }

  if (isInstagram(value)) {
    const links = extractInstagramLinks(value);

    if (!links.length) {
      await send(
        env,
        chatId,
        "⚠️ لینک اینستاگرام معتبر تشخیص داده نشد.",
        messageId,
        MAIN_MENU
      );
      return;
    }

    for (const link of links) {
      await processInstagram(env, chatId, link, messageId);
    }

    return;
  }

  if (value.startsWith("/start")) {
    const rem = await remaining(env, chatId);
    const name = chat.first_name || "دوست عزیز";

    const welcome = isNew
      ? `${greeting()} ${name} عزیز 🌟
به ربات خوش آمدید!
🕐 ${tehranDateTime()}
───────────────
🆓 سهمیه امروز: ${rem} از ${FREE_LIMIT} دانلود

💡 لینک محتوای عمومی اینستاگرام یا لینک ویدئوی یوتیوبِ متعلق به خودتان یا دارای مجوز را ارسال کنید.

از منوی زیر هم می‌توانید استفاده کنید:`
      : `سلام دوباره ${name} 👋
🆓 سهمیه امروز: ${rem} از ${FREE_LIMIT} دانلود

💡 لینک اینستاگرام یا ویدئوی یوتیوبِ مجاز را ارسال کنید.`;

    await send(env, chatId, welcome, messageId, MAIN_MENU);
    return;
  }

  if (value === BTN_BACK) {
    await send(
      env,
      chatId,
      "🏠 به منوی اصلی بازگشتید.",
      messageId,
      MAIN_MENU
    );
    return;
  }

  if (value === BTN_PRICES) {
    await send(
      env,
      chatId,
      await prices(),
      messageId,
      MAIN_MENU
    );
    return;
  }

  if (value === BTN_CREATOR) {
    await send(
      env,
      chatId,
      `👨‍💻 اطلاعات سازنده
───────────────
توسعه‌دهنده: @akh_133
📩 ارتباط و پشتیبانی: @akh_133
───────────────`,
      messageId,
      MAIN_MENU
    );
    return;
  }

  await send(
    env,
    chatId,
    `⚠️ لطفاً یکی از گزینه‌های منو را انتخاب کنید.

💡 برای دریافت محتوا، لینک اینستاگرام یا ویدئوی یوتیوبِ مجاز را ارسال کنید.`,
    messageId,
    MAIN_MENU
  );
}

// --------------------------------------------------
// Cloudflare Worker
// --------------------------------------------------

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/" || url.pathname === "/health") {
      return json({
        ok: true,
        service: "soroush-cloudflare-worker",
        time: new Date().toISOString()
      });
    }

    if (url.pathname === "/setup" && request.method === "GET") {
      const key = url.searchParams.get("key");

      if (!env.SETUP_SECRET || key !== env.SETUP_SECRET) {
        return text("Forbidden", 403);
      }

      if (!env.BOT_TOKEN || !env.WEBHOOK_SECRET) {
        return text("Missing BOT_TOKEN or WEBHOOK_SECRET", 500);
      }

      const webhookUrl =
        `${url.origin}/webhook/${env.WEBHOOK_SECRET}`;

      const result = await splus(env, "setWebhook", {
        url: webhookUrl
      });

      return json(
        {
          webhook_url: webhookUrl,
          api_result: result
        },
        result.ok ? 200 : 502
      );
    }

    if (
      url.pathname === `/webhook/${env.WEBHOOK_SECRET}` &&
      request.method === "POST"
    ) {
      let update;

      try {
        update = await request.json();
      } catch {
        return text("Invalid JSON", 400);
      }

      const callback = update.callback_query;
      if (callback) {
        try {
          await handleYouTubeCallback(env, callback);
        } catch (error) {
          console.log("CALLBACK_ERROR", error?.stack || String(error));
          const chatId = callback.message?.chat?.id;
          const messageId = callback.message?.message_id;
          if (chatId != null) {
            try { await send(env, chatId, `⚠️ خطای داخلی: ${String(error?.message || error).slice(0, 300)}`, messageId, MAIN_MENU); }
            catch (sendError) { console.log("CALLBACK_REPLY_ERROR", String(sendError)); }
          }
        }
        return json({ ok: true });
      }

      const message = update.message || update.edited_message;

      if (message) {
        if (!claimUpdate(update, message)) {
          return json({
            ok: true,
            duplicate: true
          });
        }

        try {
          // Keep the webhook invocation alive while processing. waitUntil()
          // is limited to 30 seconds after the response has been returned.
          await handleMessage(env, message);
        } catch (error) {
          console.log("HANDLE_ERROR", error?.stack || String(error));
          const chatId = message.chat?.id;
          if (chatId != null) {
            try {
              await send(
                env,
                chatId,
                `⚠️ خطای داخلی رخ داد: ${String(error?.message || error).slice(0, 350)}`,
                message.message_id,
                MAIN_MENU
              );
            } catch (sendError) {
              console.log("HANDLE_ERROR_REPLY", String(sendError));
            }
          }
        }
      }

      return json({ ok: true });
    }

    return text("Not found", 404);
  }
};