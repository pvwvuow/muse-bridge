// Muse reverse-bridge — Cloudflare Worker.
//
// Model (approved by Mohammad 2026-12-29, build ordered 2026-12-31):
// a Telegram user connects their OWN Muse outbound to this server.
// The bot never logs into the user's Muse account; no Muse password,
// cookie or token ever reaches this server. Allow cards stay in the
// Muse app — nothing here can approve them.
//
// Flow:
//   Telegram /connect  -> short pairing code (15 min, stored hashed)
//   user's Muse       -> POST /api/pair {code} -> API key (shown once,
//                          stored hashed), status=connected
//   Telegram message   -> queued in D1
//   user's Muse polls -> GET /api/poll claims messages (lease, no dupes)
//   user's Muse       -> POST /api/reply {id, claim_token, text}
//                          -> delivered back to Telegram
//
// Secrets (wrangler secret put, never in repo):
//   BOT_TOKEN       Telegram bot token for the bridge bot
//   WEBHOOK_SECRET  secret_token set on the Telegram webhook
//   ADMIN_SECRET    guards /admin/* test endpoints (disable simulate
//                   with var ALLOW_SIMULATE="0" once the bot is live)

import { INSTALL_TEXT, BRIDGE_PY } from "./assets.js";

const PAIRING_TTL_S = 15 * 60;
const CLAIM_LEASE_S = 30 * 60; // heartbeat extends; see /api/heartbeat
const QUEUE_TTL_S = 7 * 24 * 3600;
const MAX_PENDING = 20;
const MAX_TEXT = 4000;
const DAILY_CAP = 200;
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0/O/1/I/L

const now = () => Math.floor(Date.now() / 1000);

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

async function sha256Hex(s) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  const chars = [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]);
  return chars.slice(0, 4).join("") + "-" + chars.slice(4).join("");
}

function randomToken(prefix) {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  const b64 = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return prefix + b64;
}

function timingSafeEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function queueOutbound(env, chatId, text, opts = {}) {
  const id = randomToken("out_");
  await env.DB.prepare(
    "INSERT INTO outbound (id, chat_id, text, status, created_at, bot_id, markup_json, kind, payload_json) VALUES (?, ?, ?, 'queued', ?, ?, ?, ?, ?)"
  ).bind(id, chatId, String(text || "").slice(0, 4096), now(), opts.botId || null,
         opts.markup ? JSON.stringify(opts.markup) : null,
         opts.kind || "send",
         opts.payload ? JSON.stringify(opts.payload) : null).run();
  return id;
}

// Attachment byte store: R2 if bound, else D1 chunks (1MB rows).
const fileStore = {
  async put(env, key, bytes, contentType) {
    if (env.FILES) return env.FILES.put(key, bytes, { httpMetadata: { contentType } });
    await env.DB.prepare("DELETE FROM file_chunks WHERE key = ?").bind(key).run();
    const buf = new Uint8Array(bytes);
    for (let i = 0, idx = 0; i < buf.length; i += 1024 * 1024, idx++) {
      await env.DB.prepare(
        "INSERT INTO file_chunks (key, idx, chunk, content_type, created_at) VALUES (?, ?, ?, ?, ?)")
        .bind(key, idx, buf.slice(i, i + 1024 * 1024).buffer, contentType, now()).run();
    }
  },
  async get(env, key) {
    if (env.FILES) {
      const obj = await env.FILES.get(key);
      return obj ? { body: obj.body, contentType: obj.httpMetadata?.contentType } : null;
    }
    const rows = await env.DB.prepare(
      "SELECT chunk, content_type FROM file_chunks WHERE key = ? ORDER BY idx ASC").bind(key).all();
    if (!rows.results?.length) return null;
    const parts = rows.results.map((r) => new Uint8Array(r.chunk));
    const total = parts.reduce((a, b) => a + b.length, 0);
    const buf = new Uint8Array(total); let off = 0;
    for (const part of parts) { buf.set(part, off); off += part.length; }
    return { body: buf, contentType: rows.results[0].content_type };
  },
  async delete(env, key) {
    if (env.FILES) return env.FILES.delete(key);
    await env.DB.prepare("DELETE FROM file_chunks WHERE key = ?").bind(key).run();
  },
};

async function tgSend(env, chatId, text, opts = {}) {
  if (!env.BOT_TOKEN || opts.botId) {
    // Child (managed) bots: token lives only on the VM sender.
    // Relay mode (@Aimuse_Aibot): token stays in Muse Secure Vault on
    // the VM; queue for the local sender, which sends via surrogate.
    const id = await queueOutbound(env, chatId, text, opts);
    return { ok: true, relayed: true, outbound_id: id };
  }
  // Direct mode: try direct twice, then fall back to outbound relay
  // queue so a failed send is retried instead of lost.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text: String(text).slice(0, 4096),
                               ...(opts.markup ? { reply_markup: opts.markup } : {}),
                               ...(opts.parseMode ? { parse_mode: opts.parseMode } : {}) }),
      });
      if (r.ok) {
        const data = await r.json().catch(() => ({}));
        return { ok: true, direct: true, tg_message_id: data?.result?.message_id || null };
      }
      if (r.status < 500 && r.status !== 429) break;
    } catch (e) { /* transient */ }
  }
  const id = await queueOutbound(env, chatId, text, opts);
  return { ok: true, relayed: true, outbound_id: id, direct_failed: true };
}

async function issuePairingCode(env, telegramId, chatId, username) {
  const code = randomCode();
  const hash = await sha256Hex("pair:" + code.replace("-", ""));
  const t = now();
  await env.DB.prepare(
    `INSERT INTO users (telegram_id, chat_id, username, status, pairing_hash, pairing_exp, created_at)
     VALUES (?, ?, ?, 'pending', ?, ?, ?)
     ON CONFLICT(telegram_id) DO UPDATE SET
       chat_id=excluded.chat_id, username=excluded.username,
       pairing_hash=excluded.pairing_hash, pairing_exp=excluded.pairing_exp`
  ).bind(telegramId, chatId, username || null, hash, t + PAIRING_TTL_S, t).run();
  return code;
}

async function authUser(env, req, { allowUnconfirmed = false } = {}) {
  const auth = req.headers.get("authorization") || "";
  const key = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!key) return null;
  const hash = await sha256Hex("key:" + key);
  const statuses = allowUnconfirmed ? "('connected','paired_unconfirmed')" : "('connected')";
  const user = await env.DB.prepare(
    `SELECT * FROM users WHERE api_key_hash = ? AND status IN ${statuses}`
  ).bind(hash).first();
  return user || null;
}

async function authPeek(env, req) {
  // Per-user peek token: count-only scope for the lightweight hook.
  const auth = req.headers.get("authorization") || "";
  const key = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!key) return null;
  const peekHash = await sha256Hex("peek:" + key);
  const user = await env.DB.prepare(
    "SELECT * FROM users WHERE peek_key_hash = ? AND status = 'connected'"
  ).bind(peekHash).first();
  if (user) return user;
  return authUser(env, req);
}

async function cleanup(env) {
  const cutoff = now() - QUEUE_TTL_S;
  await env.DB.prepare("DELETE FROM messages WHERE (status IN ('done','expired') AND COALESCE(replied_at, created_at) < ?) OR created_at < ?").bind(cutoff, cutoff).run();
  await env.DB.prepare("DELETE FROM outbound WHERE created_at < ? AND status IN ('sent','failed')").bind(cutoff).run();
  await env.DB.prepare("DELETE FROM seen_updates WHERE at < ?").bind(cutoff).run();
  await env.DB.prepare("DELETE FROM file_chunks WHERE created_at < ?").bind(now() - 86400).run();
}

async function purgeUserQueue(env, telegramId, chatId) {
  await env.DB.prepare("DELETE FROM messages WHERE telegram_id = ? AND status IN ('queued','claimed')").bind(telegramId).run();
  if (chatId) await env.DB.prepare("DELETE FROM outbound WHERE chat_id = ? AND status IN ('queued','claimed')").bind(chatId).run();
}

async function queueMessage(env, telegramId, chatId, tgMessageId, text, botId = null, attachment = null) {
  const t = now();
  const user = await env.DB.prepare("SELECT * FROM users WHERE telegram_id = ?")
    .bind(telegramId).first();
  if (!user) return { ok: false, reason: "not_connected" };
  if (user.status === "paired_unconfirmed") return { ok: false, reason: "unconfirmed" };
  if (user.status !== "connected") return { ok: false, reason: "not_connected" };
  const dayKey = new Date(t * 1000).toISOString().slice(0, 10);
  const dayCount = user.day_key === dayKey ? user.day_count : 0;
  if (dayCount >= DAILY_CAP) return { ok: false, reason: "daily_cap" };
  const pending = await env.DB.prepare(
    "SELECT COUNT(*) AS c FROM messages WHERE telegram_id = ? AND status IN ('queued','claimed')"
  ).bind(telegramId).first();
  if (pending.c >= MAX_PENDING) return { ok: false, reason: "queue_full" };
  const id = randomToken("msg_");
  const ins = await env.DB.prepare(
    "INSERT OR IGNORE INTO messages (id, telegram_id, tg_message_id, text, status, created_at, bot_id, attachment_json, attachment_status) VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?)"
  ).bind(id, telegramId, tgMessageId || null, String(text).slice(0, MAX_TEXT), t, botId,
         attachment ? JSON.stringify(attachment) : null,
         attachment ? "pending" : "none").run();
  if (ins.meta && ins.meta.changes === 0) return { ok: true, id: null, deduped: true };
  await env.DB.prepare("UPDATE users SET day_key = ?, day_count = ? WHERE telegram_id = ?")
    .bind(dayKey, dayCount + 1, telegramId).run();
  return { ok: true, id };
}

// Mixed buttons like the panel bot: colored inline buttons in the
// message + a persistent reply-keyboard menu at the bottom.
const MENU_MARKUP = { inline_keyboard: [
  [{ text: "🔗 اتصال Muse", callback_data: "menu:connect", style: "primary" }],
  [{ text: "🤖 ربات شخصی من", callback_data: "menu:mybot", style: "success" },
   { text: "📊 وضعیت", callback_data: "menu:status" }],
  [{ text: "🏠 نسخه شخصی", callback_data: "menu:migrate" },
   { text: "❓ راهنما", callback_data: "menu:help" }],
]};
const REPLY_MENU = { keyboard: [
  [{ text: "🔗 اتصال", style: "primary" }, { text: "🤖 ربات من", style: "success" }],
  [{ text: "📊 وضعیت" }, { text: "🏠 نسخه شخصی" }, { text: "❓ راهنما" }],
], resize_keyboard: true, is_persistent: true };
const BUTTON_CMDS = { "🔗 اتصال": "/connect", "🤖 ربات من": "/mybot",
  "📊 وضعیت": "/status", "🏠 نسخه شخصی": "/migrate", "❓ راهنما": "/help" };
const WELCOME_FA = "سلام! 👋\nاینجا از تلگرام با Muse خودت حرف می‌زنی.\nیه دکمه رو بزن 👇";
const HELP_FA =
  "🔗 اتصال: Muse‌ت رو وصل کن\n" +
  "🤖 ربات من: ربات شخصی خودت\n" +
  "🏠 نسخه شخصی: سرور خودت\n\n" +
  "🔒 رمزت رو نمی‌گیریم. پیام‌ها از سرور ما رد می‌شن؛ رمز و اطلاعات حساس نفرست.";

async function registerManagedPending(env, creator, botUser) {
  const ownerId = Number(creator?.id), botId = Number(botUser?.id);
  if (!ownerId || !botId) return;
  const existing = await env.DB.prepare("SELECT bot_id FROM managed_bots WHERE bot_id = ?").bind(botId).first();
  if (existing) return; // twin delivery / already registered
  await env.DB.prepare(
    `INSERT INTO managed_pending (bot_id, owner_id, username, status, created_at)
     VALUES (?, ?, ?, 'pending', ?)
     ON CONFLICT(bot_id) DO UPDATE SET owner_id=excluded.owner_id, username=excluded.username, status='pending'`
  ).bind(botId, ownerId, botUser.username || null, now()).run();
  await tgSend(env, ownerId,
    `🤖 رباتت ساخته شد: @${botUser.username || ""}\nدارم وصلش می‌کنم…`);
}

function extractAttachment(msg) {
  const cap = (msg.caption || "").slice(0, 1000);
  if (Array.isArray(msg.photo) && msg.photo.length) {
    const ph = msg.photo[msg.photo.length - 1];
    return { kind: "photo", file_id: ph.file_id, file_size: ph.file_size || 0,
             mime: "image/jpeg", name: "photo.jpg", caption: cap };
  }
  if (msg.document) return { kind: "document", file_id: msg.document.file_id,
    file_size: msg.document.file_size || 0, mime: msg.document.mime_type || "application/octet-stream",
    name: (msg.document.file_name || "file").slice(0, 120), caption: cap };
  if (msg.voice) return { kind: "voice", file_id: msg.voice.file_id,
    file_size: msg.voice.file_size || 0, mime: msg.voice.mime_type || "audio/ogg",
    name: "voice.ogg", caption: cap, duration: msg.voice.duration };
  if (msg.audio) return { kind: "audio", file_id: msg.audio.file_id,
    file_size: msg.audio.file_size || 0, mime: msg.audio.mime_type || "audio/mpeg",
    name: (msg.audio.file_name || "audio.mp3").slice(0, 120), caption: cap };
  if (msg.video) return { kind: "video", file_id: msg.video.file_id,
    file_size: msg.video.file_size || 0, mime: msg.video.mime_type || "video/mp4",
    name: (msg.video.file_name || "video.mp4").slice(0, 120), caption: cap };
  return null;
}

async function handleCallback(env, update, origin, botCtx = null) {
  const cb = update.callback_query;
  if (!cb?.from || !cb.message?.chat) return;
  if (botCtx && cb.from.id !== botCtx.owner_id) return;
  const sendOpts = botCtx ? { botId: botCtx.bot_id } : {};
  await queueOutbound(env, cb.message.chat.id, "", { ...sendOpts, kind: "answer_callback",
    payload: { callback_query_id: cb.id } });
  const action = String(cb.data || "").replace("menu:", "");
  const cmd = { connect: "/connect", mybot: "/mybot", status: "/status",
                migrate: "/migrate", help: "/help", disconnect: "/disconnect" }[action];
  if (!cmd) return;
  await handleTelegramUpdate(env, { update_id: update.update_id, message: {
    message_id: cb.message.message_id, chat: cb.message.chat, from: cb.from, text: cmd } },
    origin, botCtx);
}

async function handleTelegramUpdate(env, update, origin, botCtx = null) {
  if (update.managed_bot?.bot && update.managed_bot?.user) {
    await registerManagedPending(env, update.managed_bot.user, update.managed_bot.bot);
    return;
  }
  const msg = update.message;
  if (!msg || !msg.chat || msg.chat.type !== "private" || !msg.from) return;
  if (!botCtx && msg.managed_bot_created?.bot) {
    await registerManagedPending(env, msg.from, msg.managed_bot_created.bot);
    return;
  }
  if (botCtx && msg.from.id !== botCtx.owner_id) {
    await tgSend(env, msg.chat.id, "🤖 این ربات شخصیه.", { botId: botCtx.bot_id });
    return;
  }
  const sendOpts = botCtx ? { botId: botCtx.bot_id } : {};
  const send = (text, extra = {}) => tgSend(env, chatId, text, { ...sendOpts, ...extra });
  const telegramId = msg.from.id;
  const chatId = msg.chat.id;
  const text = BUTTON_CMDS[(msg.text || "").trim()] || (msg.text || "").trim();

  if (text === "/start" || text === "/menu") {
    await send(WELCOME_FA, { markup: MENU_MARKUP });
    await send("منوی پایین هم همیشه دم دستته 👇", { markup: REPLY_MENU });
    return;
  }
  if (text === "/help") {
    await send(HELP_FA, { markup: { inline_keyboard: [
      ...MENU_MARKUP.inline_keyboard,
      [{ text: "✂️ قطع اتصال", callback_data: "menu:disconnect", style: "danger" }],
    ] } });
    return;
  }
  if (text === "/connect") {
    const user = await env.DB.prepare("SELECT status FROM users WHERE telegram_id = ?")
      .bind(telegramId).first();
    const code = await issuePairingCode(env, telegramId, chatId, msg.from.username);
    const again = user && user.status === "connected"
      ? "\n⚠️ اتصال قبلی جایگزین می‌شه."
      : "";
    const me = (msg.from.username ? `@${msg.from.username} ` : "") + `(آیدی ${telegramId})`;
    await send(
      "پیام بعدی رو کپی کن برای Muse خودت بفرست 👇\n" +
      `اکانتی که تأیید می‌کنی باید این باشه: ${me}` + again);
    await send(
      `می‌خوام Muse‌م رو به ربات تلگرام خودم وصل کنم. این راهنما رو بخون و اجرا کن: ${env.PUBLIC_BASE_URL || origin || ""}/install کد اتصالم: ${code}`);
    return;
  }
  if (text === "/mybot") {
    if (botCtx) {
      await send(`🤖 این ربات شخصی خودته: @${botCtx.username || ""}\nهمین‌جا پیام بده 👇`);
      return;
    }
    const existing = await env.DB.prepare(
      "SELECT bot_id, username FROM managed_bots WHERE owner_id = ? AND status = 'active'").bind(telegramId).first();
    if (existing) {
      await send(`🤖 رباتت آماده‌ست: @${existing.username}`,
        { markup: { inline_keyboard: [[{ text: "🤖 رفتن به ربات من", url: `https://t.me/${existing.username}`, style: "success" }]] } });
      return;
    }
    const manager = env.MANAGER_BOT_USERNAME || "Aimuse_Aibot";
    const base = (msg.from.username || "").replace(/[^A-Za-z0-9_]/g, "");
    const suggested = base.length >= 3 && `${base}_muse_bot`.length <= 32
      ? `${base}_muse_bot` : `muse_${randomToken("").replace(/[^A-Za-z0-9]/g, "").slice(0, 6).toLowerCase()}_bot`;
    const link = `https://t.me/newbot/${manager}/${suggested}?name=${encodeURIComponent("Muse من")}`;
    await send("🤖 با یک تپ ربات شخصی خودت رو بساز 👇",
      { markup: { inline_keyboard: [[{ text: "⚡ ساخت ربات من", url: link, style: "success" }]] } });
    return;
  }
  if (text === "/migrate") {
    await send("🏠 پیام بعدی رو کپی کن برای Muse خودت بفرست؛ خودش همه‌چیز رو منتقل می‌کنه 👇");
    await send(
      "می‌خوام Muse Bridge رو از سرور عمومی به Cloudflare و ربات شخصی خودم مهاجرت بدم. این راهنما رو بخون و همه مراحلش رو خودت انجام بده؛ اتصال فعلیم رو تا وقتی نسخه شخصی تست نشده قطع نکن: https://raw.githubusercontent.com/pvwvuow/muse-bridge/main/MIGRATE.md");
    return;
  }
  if (text === "/status") {
    const user = await env.DB.prepare("SELECT * FROM users WHERE telegram_id = ?")
      .bind(telegramId).first();
    if (user && user.status === "paired_unconfirmed") {
      await send("⏳ فقط تأیید در چت اصلی Muse مونده.", { markup: MENU_MARKUP });
    } else if (!user || user.status !== "connected") {
      await send("هنوز وصل نیستی 👇", { markup: MENU_MARKUP });
    } else {
      const pending = await env.DB.prepare(
        "SELECT COUNT(*) AS c FROM messages WHERE telegram_id = ? AND status IN ('queued','claimed')"
      ).bind(telegramId).first();
      const last = user.last_poll_at
        ? new Date(user.last_poll_at * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC"
        : "هنوز نه";
      await send(`✅ وصلی · صف: ${pending.c} · آخرین بررسی: ${last}`);
    }
    return;
  }
  if (text === "/disconnect") {
    await purgeUserQueue(env, telegramId, chatId);
    await env.DB.prepare(
      "UPDATE users SET status = 'revoked', api_key_hash = NULL, peek_key_hash = NULL, pairing_hash = NULL WHERE telegram_id = ?"
    ).bind(telegramId).run();
    await send("✂️ قطع شد.", { markup: MENU_MARKUP });
    return;
  }
  const attachment = extractAttachment(msg);
  if (!text && !attachment) {
    await send("متن، عکس، فایل یا صدا بفرست 🙏");
    return;
  }
  if (attachment && attachment.file_size > 10 * 1024 * 1024) {
    await send("⚠️ فایل بالای ۱۰ مگابایته.");
    return;
  }
  const res = await queueMessage(env, telegramId, chatId, msg.message_id,
    text || attachment.caption || "", botCtx?.bot_id || null, attachment);
  if (res.ok && res.id) {
    // Thinking indicator: edited into the reply when Muse answers.
    const thinking = await tgSend(env, chatId, "🤔 دارم فکر می‌کنم…", sendOpts);
    await env.DB.prepare(
      "UPDATE messages SET thinking_outbound_id = ?, thinking_tg_id = ? WHERE id = ?")
      .bind(thinking.outbound_id || null, thinking.tg_message_id || null, res.id).run();
    await queueOutbound(env, chatId, "", { ...sendOpts, kind: "chat_action",
      payload: { action: attachment?.kind === "photo" ? "upload_photo" : "typing" } });
  } else if (res.ok) {
    await send("📩 رسید.");
  } else if (res.reason === "unconfirmed") {
    await send("⏳ اول در چت اصلی Muse تأیید کن، بعد دوباره بفرست.");
  } else if (res.reason === "not_connected") {
    await send("هنوز وصل نیستی 👇", { markup: MENU_MARKUP });
  } else if (res.reason === "queue_full") {
    await send("⏳ صف پره؛ کمی صبر کن.");
  } else {
    await send("سقف امروز تموم شد؛ فردا بیا 🌙");
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;
    try {
      if (path === "/health") {
        return json({ ok: true, service: "muse-bridge", bot_configured: !!(env.BOT_TOKEN || env.WEBHOOK_SECRET), outbound_mode: env.BOT_TOKEN ? "direct" : "relay" });
      }
      if (path === "/install") {
        return new Response(INSTALL_TEXT,
          { headers: { "content-type": "text/plain; charset=utf-8" } });
      }
      if (path === "/bridge.py") {
        return new Response(BRIDGE_PY,
          { headers: { "content-type": "text/x-python; charset=utf-8" } });
      }

      if (path === "/tg/webhook" && req.method === "POST") {
        // Fail closed without WEBHOOK_SECRET.
        if (!env.WEBHOOK_SECRET) return json({ ok: false, error: "webhook_secret_unset" }, 503);
        if (!timingSafeEqual(req.headers.get("x-telegram-bot-api-secret-token") || "", env.WEBHOOK_SECRET)) {
          return json({ ok: false }, 403);
        }
        const update = await req.json().catch(() => null);
        if (!update || typeof update.update_id !== "number") return json({ ok: true });
        const seen = await env.DB.prepare(
          "SELECT update_id FROM seen_updates WHERE update_id = ?"
        ).bind(update.update_id).first();
        if (seen) return json({ ok: true, deduped: true });
        // Mark seen only AFTER success; failure -> Telegram retries.
        if (update.callback_query) await handleCallback(env, update, url.origin);
        else await handleTelegramUpdate(env, update, url.origin);
        await env.DB.prepare(
          "INSERT OR IGNORE INTO seen_updates (update_id, at) VALUES (?, ?)"
        ).bind(update.update_id, now()).run();
        return json({ ok: true });
      }

      const childMatch = path.match(/^\/tg\/child\/(\d+)$/);
      if (childMatch && req.method === "POST") {
        const botRow = await env.DB.prepare(
          "SELECT * FROM managed_bots WHERE bot_id = ? AND status = 'active'").bind(Number(childMatch[1])).first();
        if (!botRow) return json({ ok: false, error: "unknown_bot" }, 404);
        const secretHash = await sha256Hex("wh:" + (req.headers.get("x-telegram-bot-api-secret-token") || ""));
        if (!timingSafeEqual(secretHash, botRow.webhook_secret_hash)) return json({ ok: false }, 403);
        const update = await req.json().catch(() => null);
        if (!update || typeof update.update_id !== "number") return json({ ok: true });
        const seen = await env.DB.prepare("SELECT update_id FROM seen_updates WHERE update_id = ?")
          .bind(update.update_id).first();
        if (seen) return json({ ok: true, deduped: true });
        const ctx = { bot_id: botRow.bot_id, owner_id: botRow.owner_id, username: botRow.username };
        if (update.callback_query) await handleCallback(env, update, url.origin, ctx);
        else await handleTelegramUpdate(env, update, url.origin, ctx);
        await env.DB.prepare("INSERT OR IGNORE INTO seen_updates (update_id, at) VALUES (?, ?)")
          .bind(update.update_id, now()).run();
        return json({ ok: true });
      }

      if (path === "/api/pair" && req.method === "POST") {
        const body = await req.json().catch(() => ({}));
        const code = String(body.code || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
        if (code.length !== 8) return json({ ok: false, error: "bad_code" }, 400);
        const hash = await sha256Hex("pair:" + code);
        const user = await env.DB.prepare(
          "SELECT * FROM users WHERE pairing_hash = ? AND pairing_exp > ?"
        ).bind(hash, now()).first();
        if (!user) return json({ ok: false, error: "code_invalid_or_expired" }, 401);
        const apiKey = randomToken("mbk_");
        const peekKey = randomToken("mbp_");
        const keyHash = await sha256Hex("key:" + apiKey);
        const peekHash = await sha256Hex("peek:" + peekKey);
        // Anti-hijack: pairing activates NOTHING until owner confirms
        // the Telegram identity in main Muse chat via /api/confirm.
        await env.DB.prepare(
          `UPDATE users SET status = 'paired_unconfirmed', api_key_hash = ?, peek_key_hash = ?,
             pairing_hash = NULL, pairing_exp = NULL, connected_at = ?, confirmed_at = NULL
           WHERE telegram_id = ?`
        ).bind(keyHash, peekHash, now(), user.telegram_id).run();
        await purgeUserQueue(env, user.telegram_id, null);
        await tgSend(env, user.chat_id,
          "⏳ Muse جفت شد ولی هنوز فعال نیست. در چت اصلی Muse خودت یوزرنیم تلگرامت رو بررسی و تأیید کن تا فعال بشه.");
        return json({ ok: true, api_key: apiKey, peek_key: peekKey,
          telegram_id: user.telegram_id, username: user.username || null,
          status: "paired_unconfirmed", confirmation_required: true });
      }

      if (path === "/api/confirm" && req.method === "POST") {
        const user = await authUser(env, req, { allowUnconfirmed: true });
        if (!user) return json({ ok: false, error: "unauthorized" }, 401);
        if (user.status === "connected") return json({ ok: true, already_confirmed: true });
        await env.DB.prepare(
          "UPDATE users SET status = 'connected', confirmed_at = ? WHERE telegram_id = ? AND status = 'paired_unconfirmed'"
        ).bind(now(), user.telegram_id).run();
        await tgSend(env, user.chat_id,
          "✅ اتصال تأیید و فعال شد! از این به بعد هر پیامی اینجا بفرستی می‌رسه به Muse خودت.");
        return json({ ok: true, status: "connected" });
      }

      if (path === "/api/peek" && req.method === "GET") {
        const user = await authPeek(env, req);
        if (!user) return json({ ok: false, error: "unauthorized" }, 401);
        const row = await env.DB.prepare(
          `SELECT COUNT(*) AS c FROM messages WHERE telegram_id = ? AND
             (status = 'queued' OR (status = 'claimed' AND COALESCE(lease_until, claimed_at + ?) < ?))`
        ).bind(user.telegram_id, CLAIM_LEASE_S, now()).first();
        return json({ ok: true, pending: row.c });
      }

      if (path === "/api/heartbeat" && req.method === "POST") {
        const user = await authUser(env, req);
        if (!user) return json({ ok: false, error: "unauthorized" }, 401);
        const body = await req.json().catch(() => ({}));
        const upd = await env.DB.prepare(
          "UPDATE messages SET lease_until = ? WHERE id = ? AND telegram_id = ? AND status = 'claimed' AND claim_token = ?"
        ).bind(now() + CLAIM_LEASE_S, body.id, user.telegram_id, body.claim_token).run();
        if (!upd.meta || upd.meta.changes !== 1) return json({ ok: false, error: "claim_mismatch_or_done" }, 409);
        return json({ ok: true, lease_s: CLAIM_LEASE_S });
      }

      if (path === "/api/poll" && req.method === "GET") {
        const user = await authUser(env, req);
        if (!user) return json({ ok: false, error: "unauthorized" }, 401);
        const t = now();
        // Requeue stale claims, expire old queued messages.
        await cleanup(env);
        await env.DB.prepare(
          "UPDATE messages SET status = 'queued', claim_token = NULL, lease_until = NULL WHERE telegram_id = ? AND status = 'claimed' AND COALESCE(lease_until, claimed_at + ?) < ?"
        ).bind(user.telegram_id, CLAIM_LEASE_S, t).run();
        await env.DB.prepare(
          "UPDATE messages SET status = 'expired' WHERE telegram_id = ? AND status = 'queued' AND created_at < ?"
        ).bind(user.telegram_id, t - QUEUE_TTL_S).run();
        const rows = await env.DB.prepare(
          "SELECT id, text, tg_message_id, created_at, attachment_json, attachment_status FROM messages WHERE telegram_id = ? AND status = 'queued' ORDER BY created_at ASC LIMIT 5"
        ).bind(user.telegram_id).all();
        // Poll-session idempotency: if the poll response is lost in
        // transit, the client's retry with the same X-Poll-Session gets
        // the same claimed set back instead of an empty queue.
        const session = (req.headers.get("x-poll-session") || "").slice(0, 64) || null;
        const claimed = [];
        for (const row of rows.results || []) {
          const token = randomToken("clm_");
          const upd = await env.DB.prepare(
            "UPDATE messages SET status = 'claimed', claim_token = ?, claim_session = ?, claimed_at = ?, lease_until = ? WHERE id = ? AND status = 'queued'"
          ).bind(token, session, t, t + CLAIM_LEASE_S, row.id).run();
          if (upd.meta && upd.meta.changes === 1) {
            claimed.push({ id: row.id, text: row.text, claim_token: token, created_at: row.created_at,
                         attachment: row.attachment_json ? JSON.parse(row.attachment_json) : null,
                         attachment_status: row.attachment_status });
          }
        }
        if (session) {
          const mine = await env.DB.prepare(
            "SELECT id, text, claim_token, created_at FROM messages WHERE telegram_id = ? AND status = 'claimed' AND claim_session = ? ORDER BY created_at ASC"
          ).bind(user.telegram_id, session).all();
          const have = new Set(claimed.map((c) => c.id));
          for (const row of mine.results || []) {
            if (!have.has(row.id)) claimed.push(row);
          }
        }
        await env.DB.prepare("UPDATE users SET last_poll_at = ? WHERE telegram_id = ?")
          .bind(t, user.telegram_id).run();
        return json({ ok: true, messages: claimed });
      }

      if (path === "/api/reply" && req.method === "POST") {
        const user = await authUser(env, req);
        if (!user) return json({ ok: false, error: "unauthorized" }, 401);
        const body = await req.json().catch(() => ({}));
        const text = String(body.text || "").slice(0, MAX_TEXT);
        if (!body.id || !body.claim_token || !text) return json({ ok: false, error: "bad_request" }, 400);
        const upd = await env.DB.prepare(
          `UPDATE messages SET status = 'done', text = '', reply_text = NULL, replied_at = ?
           WHERE id = ? AND telegram_id = ? AND status = 'claimed' AND claim_token = ?`
        ).bind(now(), body.id, user.telegram_id, body.claim_token).run();
        if (!upd.meta || upd.meta.changes !== 1) {
          const prev = await env.DB.prepare(
            "SELECT status FROM messages WHERE id = ? AND telegram_id = ? AND claim_token = ?"
          ).bind(body.id, user.telegram_id, body.claim_token).first();
          if (prev && prev.status === "done") return json({ ok: true, already_replied: true });
          return json({ ok: false, error: "claim_mismatch_or_done" }, 409);
        }
        const msgRow = await env.DB.prepare(
          "SELECT bot_id, thinking_outbound_id, thinking_tg_id, attachment_json FROM messages WHERE id = ?").bind(body.id).first();
        const markup = Array.isArray(body.buttons) && body.buttons.length
          ? { inline_keyboard: body.buttons.map((row) => (Array.isArray(row) ? row : [row])
              .filter((b) => b && b.text && b.url).map((b) => ({ text: String(b.text).slice(0, 64), url: String(b.url) })))
              .filter((row) => row.length) } : null;
        let sent;
        if (env.BOT_TOKEN && !msgRow?.bot_id && msgRow?.thinking_tg_id) {
          const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/editMessageText`, {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ chat_id: user.chat_id, message_id: msgRow.thinking_tg_id,
              text, ...(markup ? { reply_markup: markup } : {}),
              ...(body.parse_mode === "HTML" ? { parse_mode: "HTML" } : {}) }),
          }).catch(() => null);
          sent = r?.ok ? { ok: true, direct: true }
            : await tgSend(env, user.chat_id, text, { markup });
        } else if (msgRow?.thinking_outbound_id) {
          const oid = await queueOutbound(env, user.chat_id, text,
            { botId: msgRow.bot_id || null, kind: "edit", markup,
              payload: { thinking_outbound_id: msgRow.thinking_outbound_id,
                         parse_mode: body.parse_mode === "HTML" ? "HTML" : null } });
          sent = { ok: true, relayed: true, outbound_id: oid };
        } else {
          sent = await tgSend(env, user.chat_id, text,
            { botId: msgRow?.bot_id || null, markup, parseMode: body.parse_mode === "HTML" ? "HTML" : null });
        }
        // Privacy scrub: attachment bytes deleted after reply.
        try { await fileStore.delete(env, "att/" + body.id); } catch (e) {}
        await env.DB.prepare("UPDATE messages SET attachment_json = NULL WHERE id = ?").bind(body.id).run();
        return json({ ok: true, delivered: sent.ok && !sent.relayed, queued_for_relay: !!sent.relayed, delivery_note: sent.skipped || sent.error || undefined });
      }

      const fileMatch = path.match(/^\/api\/file\/([A-Za-z0-9_]+)$/);
      if (fileMatch && req.method === "GET") {
        const user = await authUser(env, req);
        if (!user) return json({ ok: false, error: "unauthorized" }, 401);
        const msgRow = await env.DB.prepare(
          "SELECT attachment_json, attachment_status FROM messages WHERE id = ? AND telegram_id = ?")
          .bind(fileMatch[1], user.telegram_id).first();
        if (!msgRow?.attachment_json) return json({ ok: false, error: "no_attachment" }, 404);
        if (msgRow.attachment_status !== "ready")
          return json({ ok: false, error: "not_ready", status: msgRow.attachment_status }, 409);
        const obj = await fileStore.get(env, "att/" + fileMatch[1]);
        if (!obj) return json({ ok: false, error: "gone" }, 410);
        const att = JSON.parse(msgRow.attachment_json);
        return new Response(obj.body, { headers: {
          "content-type": att.mime || "application/octet-stream",
          "x-file-name": encodeURIComponent(att.name || "file") } });
      }

      if (path === "/api/reply-photo" && req.method === "POST") {
        const user = await authUser(env, req);
        if (!user) return json({ ok: false, error: "unauthorized" }, 401);
        const msgId = req.headers.get("x-message-id") || "";
        const claim = req.headers.get("x-claim-token") || "";
        const caption = decodeURIComponent(req.headers.get("x-caption") || "").slice(0, 1024);
        const bytes = await req.arrayBuffer();
        if (!msgId || !claim || bytes.byteLength === 0) return json({ ok: false, error: "bad_request" }, 400);
        if (bytes.byteLength > 10 * 1024 * 1024) return json({ ok: false, error: "too_large" }, 413);
        const upd = await env.DB.prepare(
          `UPDATE messages SET status = 'done', text = '', reply_text = NULL, replied_at = ?
           WHERE id = ? AND telegram_id = ? AND status = 'claimed' AND claim_token = ?`)
          .bind(now(), msgId, user.telegram_id, claim).run();
        if (!upd.meta || upd.meta.changes !== 1) return json({ ok: false, error: "claim_mismatch_or_done" }, 409);
        const msgRow = await env.DB.prepare(
          "SELECT bot_id, thinking_outbound_id FROM messages WHERE id = ?").bind(msgId).first();
        await fileStore.put(env, "out/" + msgId, bytes,
          req.headers.get("content-type") || "image/jpeg");
        const oid = await queueOutbound(env, user.chat_id, caption,
          { botId: msgRow?.bot_id || null, kind: "photo",
            payload: { r2_key: "out/" + msgId, thinking_outbound_id: msgRow?.thinking_outbound_id || null } });
        return json({ ok: true, queued_for_relay: true, outbound_id: oid });
      }

      if (path === "/api/ack" && req.method === "POST") {
        const user = await authUser(env, req);
        if (!user) return json({ ok: false, error: "unauthorized" }, 401);
        const body = await req.json().catch(() => ({}));
        const upd = await env.DB.prepare(
          `UPDATE messages SET status = 'done', text = '', reply_text = NULL, replied_at = ?
           WHERE id = ? AND telegram_id = ? AND status = 'claimed' AND claim_token = ?`
        ).bind(now(), body.id, user.telegram_id, body.claim_token).run();
        if (!upd.meta || upd.meta.changes !== 1) {
          const prev = await env.DB.prepare(
            "SELECT status FROM messages WHERE id = ? AND telegram_id = ? AND claim_token = ?"
          ).bind(body.id, user.telegram_id, body.claim_token).first();
          if (prev && prev.status === "done") return json({ ok: true, already_done: true });
          return json({ ok: false, error: "claim_mismatch_or_done" }, 409);
        }
        return json({ ok: true });
      }

      if (path === "/api/disconnect" && req.method === "POST") {
        const user = await authUser(env, req, { allowUnconfirmed: true });
        if (!user) return json({ ok: false, error: "unauthorized" }, 401);
        await purgeUserQueue(env, user.telegram_id, user.chat_id);
        await env.DB.prepare(
          "UPDATE users SET status = 'revoked', api_key_hash = NULL, peek_key_hash = NULL WHERE telegram_id = ?"
        ).bind(user.telegram_id).run();
        return json({ ok: true });
      }

      // Admin/test endpoints. Guarded by ADMIN_SECRET; simulate can be
      // switched off (ALLOW_SIMULATE="0") once the real bot is live.
      if (path.startsWith("/admin/")) {
        if (!env.ADMIN_SECRET ||
            !timingSafeEqual(req.headers.get("x-admin-secret") || "", env.ADMIN_SECRET)) {
          return json({ ok: false, error: "unauthorized" }, 401);
        }
        const isBinaryUpload = req.method === "POST" &&
          /^\/admin\/attachments\/[A-Za-z0-9_]+$/.test(path) && !path.endsWith("/fail");
        const body = isBinaryUpload ? {} : await req.json().catch(() => ({}));
        if (path === "/admin/issue-code" && req.method === "POST") {
          if (!body.telegram_id) return json({ ok: false, error: "telegram_id required" }, 400);
          const code = await issuePairingCode(
            env, Number(body.telegram_id), Number(body.chat_id || body.telegram_id), body.username);
          return json({ ok: true, code, expires_in_s: PAIRING_TTL_S });
        }
        if (path === "/admin/simulate-message" && req.method === "POST") {
          if (env.ALLOW_SIMULATE === "0") return json({ ok: false, error: "simulate_disabled" }, 403);
          const res = await queueMessage(env, Number(body.telegram_id), null, null, String(body.text || ""));
          return json(res, res.ok ? 200 : 409);
        }
        if (path === "/admin/outbound" && req.method === "GET") {
          // Long-poll: ?wait=<seconds> (max 25) holds the request until a
          // message is queued, so the relay sender delivers in ~1s instead
          // of waiting out a fixed poll interval. wait=0/absent = instant.
          const waitS = Math.min(25, Math.max(0,
            Number(url.searchParams.get("wait")) || 0));
          const deadline = Date.now() + waitS * 1000;
          for (;;) {
            const t = now();
            await env.DB.prepare(
              "UPDATE outbound SET status='queued', claim_token=NULL WHERE status='claimed' AND claimed_at < ?"
            ).bind(t - 300).run();
            const rows = await env.DB.prepare(
              "SELECT id, chat_id, text, bot_id, markup_json, kind, payload_json FROM outbound WHERE status='queued' AND COALESCE(next_attempt_at, 0) <= ? ORDER BY created_at ASC, rowid ASC LIMIT 20"
            ).bind(t).all();
            const claimed = [];
            for (const row of rows.results || []) {
              const token = randomToken("oclm_");
              const upd = await env.DB.prepare(
                "UPDATE outbound SET status='claimed', claim_token=?, claimed_at=?, attempts=attempts+1 WHERE id=? AND status='queued'"
              ).bind(token, t, row.id).run();
              if (upd.meta && upd.meta.changes === 1) claimed.push({ ...row, claim_token: token });
            }
            if (claimed.length || Date.now() >= deadline) {
              return json({ ok: true, messages: claimed });
            }
            await new Promise((r) => setTimeout(r,
              Math.min(400, Math.max(0, deadline - Date.now()))));
          }
        }
        if (path === "/admin/outbound/ack" && req.method === "POST") {
          const okSend = body.ok === true;
          const upd = await env.DB.prepare(
            okSend
              ? "UPDATE outbound SET status='sent', text='', sent_at=?, tg_message_id=? WHERE id=? AND status='claimed' AND claim_token=?"
              : "UPDATE outbound SET status=CASE WHEN attempts>=8 THEN 'failed' ELSE 'queued' END, claim_token=NULL, last_error=?, next_attempt_at=? + attempts*60 WHERE id=? AND status='claimed' AND claim_token=?"
          ).bind(...(okSend ? [now(), body.tg_message_id || null, body.id, body.claim_token]
                            : [String(body.error || "send_failed").slice(0, 200), now(), body.id, body.claim_token])).run();
          if (!upd.meta || upd.meta.changes !== 1) return json({ ok: false, error: "claim_mismatch" }, 409);
          return json({ ok: true });
        }
        if (path === "/admin/managed/pending" && req.method === "GET") {
          const rows = await env.DB.prepare(
            "SELECT bot_id, owner_id, username FROM managed_pending WHERE status = 'pending' ORDER BY created_at ASC LIMIT 10").all();
          return json({ ok: true, pending: rows.results || [] });
        }
        if (path === "/admin/managed/ack" && req.method === "POST") {
          const botId = Number(body.bot_id), ownerId = Number(body.owner_id);
          if (!botId || !ownerId || !body.webhook_secret) return json({ ok: false, error: "bad_request" }, 400);
          const hash = await sha256Hex("wh:" + String(body.webhook_secret));
          await env.DB.prepare(
            `INSERT INTO managed_bots (bot_id, owner_id, username, webhook_secret_hash, status, created_at)
             VALUES (?, ?, ?, ?, 'active', ?)
             ON CONFLICT(bot_id) DO UPDATE SET owner_id=excluded.owner_id, username=excluded.username,
               webhook_secret_hash=excluded.webhook_secret_hash, status='active'`
          ).bind(botId, ownerId, body.username || null, hash, now()).run();
          await env.DB.prepare("UPDATE managed_pending SET status='done' WHERE bot_id = ?").bind(botId).run();
          await env.DB.prepare(
            "UPDATE users SET bot_id = ?, bot_username = ? WHERE telegram_id = ?")
            .bind(botId, body.username || null, ownerId).run();
          await tgSend(env, ownerId,
            `✅ رباتت وصل شد: @${body.username || ""}`,
            body.username ? { markup: { inline_keyboard: [[{ text: "🤖 رفتن به ربات من", url: `https://t.me/${body.username}`, style: "success" }]] } } : {});
          return json({ ok: true });
        }
        if (path === "/admin/managed/fail" && req.method === "POST") {
          await env.DB.prepare("UPDATE managed_pending SET status='failed', error=? WHERE bot_id=?")
            .bind(String(body.error || "failed").slice(0, 200), Number(body.bot_id)).run();
          if (body.owner_id) await tgSend(env, Number(body.owner_id),
            "⚠️ وصل نشد؛ دوباره دکمه ربات من رو بزن.", { markup: MENU_MARKUP });
          return json({ ok: true });
        }
        if (path === "/admin/attachments/pending" && req.method === "GET") {
          const rows = await env.DB.prepare(
            `SELECT id, bot_id, attachment_json FROM messages
             WHERE attachment_status = 'pending' AND attachment_json IS NOT NULL
             ORDER BY created_at ASC LIMIT 10`).all();
          return json({ ok: true, pending: (rows.results || []).map((r) => ({
            id: r.id, bot_id: r.bot_id, attachment: JSON.parse(r.attachment_json) })) });
        }
        const attUp = path.match(/^\/admin\/attachments\/([A-Za-z0-9_]+)$/);
        if (attUp && req.method === "POST") {
          const bytes = await req.arrayBuffer();
          if (bytes.byteLength > 10 * 1024 * 1024) return json({ ok: false, error: "too_large" }, 413);
          await fileStore.put(env, "att/" + attUp[1], bytes,
            req.headers.get("content-type") || "application/octet-stream");
          await env.DB.prepare("UPDATE messages SET attachment_status='ready' WHERE id=?").bind(attUp[1]).run();
          return json({ ok: true, bytes: bytes.byteLength });
        }
        if (attUp && req.method === "GET") {
          // Sender fetches outbound photo bytes to deliver via Telegram.
          const obj = await fileStore.get(env, "out/" + attUp[1]);
          if (!obj) return json({ ok: false, error: "gone" }, 410);
          return new Response(obj.body, { headers: {
            "content-type": obj.contentType || "image/jpeg" } });
        }
        if (path === "/admin/attachments/fail" && req.method === "POST") {
          await env.DB.prepare("UPDATE messages SET attachment_status='failed' WHERE id=?").bind(body.id).run();
          return json({ ok: true });
        }
        if (path === "/admin/stats" && req.method === "GET") {
          const u = await env.DB.prepare("SELECT status, COUNT(*) AS c FROM users GROUP BY status").all();
          const m = await env.DB.prepare("SELECT status, COUNT(*) AS c FROM messages GROUP BY status").all();
          return json({ ok: true, users: u.results, messages: m.results });
        }
      }

      return json({ ok: false, error: "not_found" }, 404);
    } catch (e) {
      return json({ ok: false, error: "internal", detail: String(e).slice(0, 200) }, 500);
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(cleanup(env));
  },
};
