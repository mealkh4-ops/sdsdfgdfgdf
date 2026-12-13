const API = "https://api.splus.ir/bot";
const FASTSAVER = "https://api.fastsaver.io/v1/fetch";
const FREE_LIMIT = 20;
const MAX_VIDEO = 50 * 1024 * 1024;
const MAX_PHOTO = 10 * 1024 * 1024;

const BTN_PRICES = "💰 نرخ دلار و طلا";
const BTN_CREATOR = "👨‍💻 اطلاعات سازنده";
const BTN_BACK = "🔙 بازگشت به منو";
const MAIN_MENU = {
  keyboard: [[{text: BTN_PRICES}], [{text: BTN_CREATOR}]],
  resize_keyboard: true,
  one_time_keyboard: false
};

function json(data, status=200) {
  return new Response(JSON.stringify(data), {
    status, headers: {"content-type":"application/json; charset=utf-8"}
  });
}
function text(data, status=200) {
  return new Response(data, {status, headers: {"content-type":"text/plain; charset=utf-8"}});
}
function tehranDate() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone:"Asia/Tehran", year:"numeric", month:"2-digit", day:"2-digit"
  }).format(new Date());
}
function tehranDateTime() {
  return new Intl.DateTimeFormat("fa-IR", {
    timeZone:"Asia/Tehran", dateStyle:"full", timeStyle:"medium"
  }).format(new Date());
}
function greeting() {
  const h = Number(new Intl.DateTimeFormat("en-US", {
    timeZone:"Asia/Tehran", hour:"2-digit", hourCycle:"h23"
  }).format(new Date()));
  if (h >= 5 && h < 12) return "صبح بخیر";
  if (h >= 12 && h < 17) return "ظهر بخیر";
  if (h >= 17 && h < 21) return "عصر بخیر";
  return "شب بخیر";
}
function normalizeInstagram(link) {
  return link.trim().replace(/[.,!?،؛)\]}>\"']+$/g, "").split("?")[0].split("#")[0]
    .replace(/^(?!https?:\/\/)/i, "https://");
}
function extractInstagramLinks(value) {
  const re = /(?:https?:\/\/)?(?:www\.)?instagram\.com\/(?:reel|reels|p|tv|stories)\/[^\s<>"']+/ig;
  return [...new Set([...(value || "").matchAll(re)].map(m => normalizeInstagram(m[0])))];
}
function isInstagram(value) {
  return /(?:https?:\/\/)?(?:www\.)?instagram\.com\/(?:reel|reels|p|tv|stories)\//i.test(value || "");
}
async function splus(env, method, params={}) {
  const res = await fetch(`${API}${env.BOT_TOKEN}/${method}`, {
    method:"POST",
    headers:{"content-type":"application/json"},
    body:JSON.stringify(params)
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) return {ok:false, description:`HTTP ${res.status}`, ...body};
  return body;
}
async function send(env, chat_id, message, reply_to_message_id=null, reply_markup=null) {
  const p = {chat_id, text:message};
  if (reply_to_message_id) p.reply_to_message_id = reply_to_message_id;
  if (reply_markup) p.reply_markup = reply_markup;
  return splus(env, "sendMessage", p);
}
async function deleteMessage(env, chat_id, message_id) {
  return splus(env, "deleteMessage", {chat_id, message_id});
}
async function ensureUser(env, chat) {
  const id = String(chat.id);
  const old = await env.DB.prepare("SELECT chat_id FROM users WHERE chat_id=?").bind(id).first();
  await env.DB.prepare(`
    INSERT INTO users(chat_id, first_name, username, is_blocked, created_at)
    VALUES(?,?,?,0,datetime('now'))
    ON CONFLICT(chat_id) DO UPDATE SET
      first_name=excluded.first_name, username=excluded.username
  `).bind(id, chat.first_name || "", chat.username || "").run();
  return !old;
}
async function userBlocked(env, id) {
  const row = await env.DB.prepare("SELECT is_blocked FROM users WHERE chat_id=?")
    .bind(String(id)).first();
  return !!row?.is_blocked;
}
async function quotaUsed(env, id) {
  const row = await env.DB.prepare(
    "SELECT used FROM daily_limits WHERE chat_id=? AND day=?"
  ).bind(String(id), tehranDate()).first();
  return Number(row?.used || 0);
}
async function consumeQuota(env, id) {
  const day = tehranDate();
  const row = await env.DB.prepare(
    "SELECT used FROM daily_limits WHERE chat_id=? AND day=?"
  ).bind(String(id), day).first();
  if (Number(row?.used || 0) >= FREE_LIMIT) return false;
  await env.DB.prepare(`
    INSERT INTO daily_limits(chat_id,day,used) VALUES(?,?,1)
    ON CONFLICT(chat_id,day) DO UPDATE SET used=used+1
  `).bind(String(id), day).run();
  return true;
}
async function refundQuota(env, id) {
  await env.DB.prepare(
    "UPDATE daily_limits SET used=MAX(0,used-1) WHERE chat_id=? AND day=?"
  ).bind(String(id), tehranDate()).run();
}
async function remaining(env, id) {
  return Math.max(0, FREE_LIMIT - await quotaUsed(env, id));
}
async function logMessage(env, id, value) {
  await env.DB.prepare(
    "INSERT INTO message_logs(chat_id,message_text,created_at) VALUES(?,?,datetime('now'))"
  ).bind(String(id), String(value || "").slice(0,500)).run();
}
async function prices() {
  try {
    const r = await fetch("https://call1.tgju.org/ajax.json", {
      headers:{"user-agent":"Mozilla/5.0"}
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const c = (await r.json()).current || {};
    const find = (...keys) => {
      for (const k of keys) if (c[k]?.p && c[k].p !== "0") return c[k].p;
      return "—";
    };
    return `💰 قیمت‌های لحظه‌ای
───────────────
💵 دلار: ${find("price_dollar_rl","dollar_rl")} ریال
───────────────
🥇 گرم طلا: ${find("geram18")} ریال
🪙 سکه: ${find("sekke_emami","sekee")} ریال
🪙 نیم: ${find("sekke_nim","nim")} ریال
🪙 ربع: ${find("sekke_rob","rob")} ریال
───────────────
🕐 ${tehranDateTime()}`;
  } catch (e) {
    console.log("PRICE_ERROR", String(e));
    return "⚠️ دریافت قیمت‌ها در حال حاضر امکان‌پذیر نیست.";
  }
}
async function fetchFastSaver(env, url) {
  const r = await fetch(`${FASTSAVER}?url=${encodeURIComponent(url)}`, {
    headers:{"X-Api-Key":env.FASTSAVER_API_KEY}
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok || !body.ok) {
    throw new Error(body.detail || body.error || body.message || `FastSaver HTTP ${r.status}`);
  }
  return body;
}
function classify(data) {
  const general = data.caption || data.title || "";
  if (data.type === "album") {
    return (data.items || []).filter(x => x.download_url).map((x,i) => ({
      url:x.download_url, type:x.type || "video", caption:x.caption || (i===0 ? general : "")
    }));
  }
  if (data.download_url) {
    return [{url:data.download_url, type:(data.type==="image" || data.type==="photo")?"image":"video", caption:general}];
  }
  return [];
}
async function sendMedia(env, chatId, item, replyId) {
  const video = item.type === "video";
  const limit = video ? MAX_VIDEO : MAX_PHOTO;
  const kind = video ? "ویدیو" : "تصویر";
  const media = await fetch(item.url, {headers:{"user-agent":"Mozilla/5.0"}});
  if (!media.ok) throw new Error(`خطای دریافت فایل: HTTP ${media.status}`);
  const contentType = (media.headers.get("content-type") || "").toLowerCase();
  if (contentType && !(video ? contentType.startsWith("video/") || contentType.includes("octet-stream")
                                  : contentType.startsWith("image/") || contentType.includes("octet-stream"))) {
    throw new Error(`نوع فایل دریافتی با ${kind} هم‌خوانی ندارد.`);
  }
  const declared = Number(media.headers.get("content-length") || 0);
  if (declared > limit) throw new Error(`حجم ${kind} بیش از ${limit/1024/1024} مگابایت است.`);
  const bytes = await media.arrayBuffer();
  if (!bytes.byteLength) throw new Error(`فایل ${kind} خالی است.`);
  if (bytes.byteLength > limit) throw new Error(`حجم ${kind} بیش از ${limit/1024/1024} مگابایت است.`);
  const form = new FormData();
  form.set("chat_id", String(chatId));
  if (item.caption) form.set("caption", String(item.caption).slice(0,1000));
  if (replyId) form.set("reply_to_message_id", String(replyId));
  const mime = contentType.startsWith(video ? "video/" : "image/")
    ? contentType.split(";")[0] : (video ? "video/mp4" : "image/jpeg");
  form.set(video ? "video" : "photo", new File([bytes], video ? "video.mp4" : "photo.jpg", {type:mime}));
  const r = await fetch(`${API}${env.BOT_TOKEN}/${video ? "sendVideo" : "sendPhoto"}`, {
    method:"POST", body:form
  });
  const result = await r.json().catch(() => ({}));
  if (!r.ok || !result.ok) throw new Error(result.description || `ارسال ${kind} ناموفق بود.`);
  return result;
}
async function processInstagram(env, chatId, url, messageId) {
  if (!(await consumeQuota(env, chatId))) {
    await send(env, chatId,
      `⛔ سهمیه دانلود امروز شما تمام شده است.\n\n🔋 محدودیت روزانه: ${FREE_LIMIT} دانلود\n🕛 سهمیه در ساعت ۰۰:۰۰ به وقت تهران شارژ می‌شود.`,
      messageId, MAIN_MENU);
    return;
  }
  let success = false;
  try {
    const progress = await send(env, chatId, "📥 در حال دریافت و ارسال محتوا...", messageId);
    const progressId = progress?.result?.message_id;
    const data = await fetchFastSaver(env, url);
    const items = classify(data);
    if (!items.length) throw new Error("محتوایی برای این لینک پیدا نشد.");
    for (const item of items) await sendMedia(env, chatId, item, messageId);
    success = true;
    await env.DB.prepare(
      "INSERT INTO activity_logs(chat_id,url,created_at) VALUES(?,?,datetime('now'))"
    ).bind(String(chatId), url).run();
    await send(env, chatId,
      `✅ دریافت و ارسال محتوا با موفقیت انجام شد.\n\n🔋 سهمیه باقی‌مانده امروز: ${await remaining(env,chatId)} از ${FREE_LIMIT}`,
      messageId, MAIN_MENU);
    if (progressId) await deleteMessage(env, chatId, progressId);
  } catch (e) {
    await refundQuota(env, chatId);
    console.log("INSTAGRAM_ERROR", String(e));
    await send(env, chatId,
      `⚠️ دریافت یا ارسال محتوا ناموفق بود.\n${String(e.message || e).slice(0,500)}\nسهمیه دانلود شما کسر نشد.\n\n🔁 لطفاً دوباره تلاش کنید.`,
      messageId, MAIN_MENU);
  }
}
async function adminCommand(env, chatId, value, messageId) {
  if (value === "/users") {
    const {results=[]} = await env.DB.prepare(
      "SELECT chat_id,first_name,username,is_blocked FROM users ORDER BY CAST(chat_id AS INTEGER) LIMIT 50"
    ).all();
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM users").first();
    const lines = ["👥 فهرست کاربران","───────────────",`تعداد کل: ${count?.n || 0}`];
    for (const u of results) {
      lines.push(`${u.is_blocked ? "🚫":"✅"} ${u.first_name || "بدون نام"} | ID: ${u.chat_id} | باقی‌مانده: ${await remaining(env,u.chat_id)}`);
    }
    await send(env,chatId,lines.join("\n"),messageId); return true;
  }
  if (value.startsWith("/block ") || value.startsWith("/unblock ")) {
    const [cmd,id] = value.split(/\s+/,2);
    if (!/^\d+$/.test(id || "")) await send(env,chatId,"شناسه کاربر معتبر نیست.",messageId);
    else {
      const result = await env.DB.prepare("UPDATE users SET is_blocked=? WHERE chat_id=?")
        .bind(cmd==="/block"?1:0,id).run();
      await send(env,chatId,result.meta.changes ? "✅ انجام شد." : "⚠️ کاربر پیدا نشد.",messageId);
    }
    return true;
  }
  if (value.startsWith("/send ")) {
    const p = value.match(/^\/send\s+(\d+)\s+([\s\S]+)$/);
    if (!p) await send(env,chatId,"فرمت: /send chatid متن پیام",messageId);
    else {
      const r = await send(env,p[1],p[2]);
      await send(env,chatId,r.ok?"✅ پیام ارسال شد.":"⚠️ ارسال ناموفق بود.",messageId);
    }
    return true;
  }
  if (value.startsWith("/all ")) {
    const body = value.slice(5).trim();
    if (!body) { await send(env,chatId,"فرمت: /all متن پیام",messageId); return true; }
    const {results=[]} = await env.DB.prepare(
      "SELECT chat_id FROM users WHERE is_blocked=0 ORDER BY created_at DESC LIMIT 80"
    ).all();
    let ok=0, fail=0;
    for (const u of results) {
      const r = await send(env,u.chat_id,body);
      if (r.ok) ok++; else fail++;
    }
    await send(env,chatId,`📤 ارسال همگانی (حداکثر ۸۰ کاربر در هر نوبت)\n✅ موفق: ${ok}\n⚠️ ناموفق: ${fail}`,messageId);
    return true;
  }
  if (value.startsWith("/factor ")) {
    const id = value.split(/\s+/)[1];
    if (!/^\d+$/.test(id || "")) await send(env,chatId,"فرمت: /factor chatid",messageId);
    else {
      const a = await env.DB.prepare(
        "SELECT url,created_at FROM activity_logs WHERE chat_id=? AND created_at>=datetime('now','-1 day') ORDER BY created_at DESC LIMIT 30"
      ).bind(id).all();
      const m = await env.DB.prepare(
        "SELECT message_text,created_at FROM message_logs WHERE chat_id=? AND created_at>=datetime('now','-1 day') ORDER BY created_at DESC LIMIT 30"
      ).bind(id).all();
      const lines = [`📊 فعالیت ۲۴ ساعت اخیر کاربر ${id}`,"───────────────",`📥 دانلودها (${a.results.length}):`,
        ...(a.results.length?a.results.map(x=>`• ${x.created_at} — ${x.url.slice(0,60)}`):["• بدون دانلود"]),
        "───────────────",`✍️ پیام‌ها (${m.results.length}):`,
        ...(m.results.length?m.results.map(x=>`• ${x.created_at} — ${x.message_text.slice(0,60)}`):["• بدون پیام"])];
      await send(env,chatId,lines.join("\n").slice(0,3500),messageId);
    }
    return true;
  }
  return false;
}
async function handleMessage(env, message) {
  const chat = message.chat || {};
  const chatId = chat.id;
  const messageId = message.message_id;
  const value = (message.text || "").trim();
  if (chatId == null || messageId == null || !value) return;
  const isNew = await ensureUser(env,chat);
  if (await userBlocked(env,chatId) && String(chatId)!==String(env.ADMIN_ID)) {
    await send(env,chatId,"⛔ دسترسی شما به ربات مسدود شده است.",messageId); return;
  }
  if (!value.startsWith("/")) await logMessage(env,chatId,value);
  if (String(chatId)===String(env.ADMIN_ID) && env.ADMIN_ID) {
    if (await adminCommand(env,chatId,value,messageId)) return;
  }
  if (isInstagram(value)) {
    const links = extractInstagramLinks(value);
    if (!links.length) { await send(env,chatId,"⚠️ لینک اینستاگرام معتبر تشخیص داده نشد.",messageId,MAIN_MENU); return; }
    for (const link of links) await processInstagram(env,chatId,link,messageId);
    return;
  }
  if (value.startsWith("/start")) {
    const rem = await remaining(env,chatId);
    const name = chat.first_name || "دوست عزیز";
    const welcome = isNew
      ? `${greeting()} ${name} عزیز 🌟\nبه ربات خوش آمدید!\n🕐 ${tehranDateTime()}\n───────────────\n🆓 سهمیه امروز: ${rem} از ${FREE_LIMIT} دانلود\n\n💡 لینک ریلز، پست یا محتوای عمومی اینستاگرام را ارسال کنید تا دریافت و برایتان ارسال شود.\n\nاز منوی زیر هم می‌توانید استفاده کنید:`
      : `سلام دوباره ${name} 👋\n🆓 سهمیه امروز: ${rem} از ${FREE_LIMIT} دانلود\n\n💡 لینک اینستاگرام را ارسال کنید تا دریافت شود.`;
    await send(env,chatId,welcome,messageId,MAIN_MENU); return;
  }
  if (value===BTN_BACK) { await send(env,chatId,"🏠 به منوی اصلی بازگشتید.",messageId,MAIN_MENU); return; }
  if (value===BTN_PRICES) { await send(env,chatId,await prices(),messageId,MAIN_MENU); return; }
  if (value===BTN_CREATOR) {
    await send(env,chatId,"👨‍💻 اطلاعات سازنده\n───────────────\nتوسعه‌دهنده: @akh_133\n📩 ارتباط و پشتیبانی: @akh_133\n───────────────",messageId,MAIN_MENU); return;
  }
  await send(env,chatId,"⚠️ لطفاً یکی از گزینه‌های منو را انتخاب کنید.\n\n💡 برای دریافت محتوا، لینک اینستاگرام را ارسال کنید.",messageId,MAIN_MENU);
}
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/" || url.pathname === "/health") {
      return json({ok:true,service:"soroush-cloudflare-worker",time:new Date().toISOString()});
    }
    if (url.pathname === "/setup" && request.method === "GET") {
      const key = url.searchParams.get("key");
      if (!env.SETUP_SECRET || key !== env.SETUP_SECRET) return text("Forbidden",403);
      if (!env.BOT_TOKEN || !env.WEBHOOK_SECRET) return text("Missing BOT_TOKEN or WEBHOOK_SECRET",500);
      const webhookUrl = `${url.origin}/webhook/${env.WEBHOOK_SECRET}`;
      const result = await splus(env,"setWebhook",{url:webhookUrl});
      return json({webhook_url:webhookUrl,api_result:result},result.ok?200:502);
    }
    if (url.pathname === `/webhook/${env.WEBHOOK_SECRET}` && request.method === "POST") {
      let update;
      try { update = await request.json(); } catch { return text("Invalid JSON",400); }
      const message = update.message || update.edited_message;
      if (message) {
        try { await handleMessage(env,message); }
        catch (e) {
          console.log("HANDLE_ERROR",String(e));
          const chatId = message.chat?.id;
          if (chatId != null) await send(env,chatId,"⚠️ خطای داخلی رخ داد. لطفاً دوباره تلاش کنید.",message.message_id,MAIN_MENU);
        }
      }
      return json({ok:true});
    }
    return text("Not found",404);
  }
};
