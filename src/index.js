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

async function tgSend(env, chatId, text) {
  if (!env.BOT_TOKEN) {
    // Relay mode (@Aimuse_Aibot): token stays in Muse Secure Vault on
    // the VM; queue for the local sender, which sends via surrogate.
    const id = randomToken("out_");
    await env.DB.prepare(
      "INSERT INTO outbound (id, chat_id, text, status, created_at) VALUES (?, ?, ?, 'queued', ?)"
    ).bind(id, chatId, String(text).slice(0, 4096), now()).run();
    return { ok: true, relayed: true, outbound_id: id };
  }
  // Direct mode: try direct twice, then fall back to outbound relay
  // queue so a failed send is retried instead of lost.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text: String(text).slice(0, 4096) }),
      });
      if (r.ok) return { ok: true, direct: true };
      if (r.status < 500 && r.status !== 429) break;
    } catch (e) { /* transient */ }
  }
  const id = randomToken("out_");
  await env.DB.prepare(
    "INSERT INTO outbound (id, chat_id, text, status, created_at) VALUES (?, ?, ?, 'queued', ?)"
  ).bind(id, chatId, String(text).slice(0, 4096), now()).run();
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
}

async function purgeUserQueue(env, telegramId, chatId) {
  await env.DB.prepare("DELETE FROM messages WHERE telegram_id = ? AND status IN ('queued','claimed')").bind(telegramId).run();
  if (chatId) await env.DB.prepare("DELETE FROM outbound WHERE chat_id = ? AND status IN ('queued','claimed')").bind(chatId).run();
}

async function queueMessage(env, telegramId, chatId, tgMessageId, text) {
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
    "INSERT OR IGNORE INTO messages (id, telegram_id, tg_message_id, text, status, created_at) VALUES (?, ?, ?, ?, 'queued', ?)"
  ).bind(id, telegramId, tgMessageId || null, String(text).slice(0, MAX_TEXT), t).run();
  if (ins.meta && ins.meta.changes === 0) return { ok: true, id: null, deduped: true };
  await env.DB.prepare("UPDATE users SET day_key = ?, day_count = ? WHERE telegram_id = ?")
    .bind(dayKey, dayCount + 1, telegramId).run();
  return { ok: true, id };
}

const HELP_FA =
  "سلام! 👋 این ربات پل بین تلگرام و Muse خودته.\n\n" +
  "با /connect یه کد اتصال می‌گیری، اون رو به Muse خودت می‌دی و بعدش همین‌جا عادی پیام می‌دی؛ هیچ کدی لازم نیست. Muse تو در حالت محدود کار می‌کنه: کارهای عادی رو انجام می‌ده، کار حساس رو اول در چت اصلی Muse ازت تأیید می‌گیره.\n\n" +
  "⚠️ شفاف بگیم: پیام‌ها از سرور ما رد می‌شن و صاحب سرور از نظر فنی می‌تونه متن رو ببینه یا پیام جعلی بذاره. «حالت محدود» دستور متنی به Muse توئه و اجبار فنی نداره؛ تأیید کار حساس در چت اصلی برای همینه. حالت سخت‌گیرانه اختیاری کد یک‌بارمصرف هم به سالم‌بودن bridge.py بستگی داره؛ نصب از ریپوی عمومی با بررسی هش انجام می‌شه.\n\n" +
  "🔒 ما هیچ‌وقت وارد اکانت Muse تو نمی‌شیم و رمزت رو نمی‌گیریم؛ Muse خودت به سرور ما وصل می‌شه.\n" +
  "دستورها: /connect اتصال • /status وضعیت • /disconnect قطع اتصال";

async function handleTelegramUpdate(env, update) {
  const msg = update.message;
  if (!msg || !msg.chat || msg.chat.type !== "private" || !msg.from) return;
  const telegramId = msg.from.id;
  const chatId = msg.chat.id;
  const text = (msg.text || "").trim();

  if (text === "/start" || text === "/help") {
    await tgSend(env, chatId, HELP_FA);
    return;
  }
  if (text === "/connect") {
    const user = await env.DB.prepare("SELECT status FROM users WHERE telegram_id = ?")
      .bind(telegramId).first();
    const code = await issuePairingCode(env, telegramId, chatId, msg.from.username);
    const again = user && user.status === "connected"
      ? "\n\n⚠️ قبلاً وصل بودی؛ با این کد جدید، اتصال قبلی جایگزین می‌شه."
      : "";
    await tgSend(env, chatId,
      `کد اتصال تو: ${code}\n⏳ تا ۱۵ دقیقه معتبره.\n\n` +
      "این متن رو کپی کن و به Muse خودت بفرست:\n\n" +
      `«می‌خوام Muse‌م رو به ربات تلگرام وصل کنم. این راهنما رو بخون و دقیق اجرا کن: ${env.PUBLIC_BASE_URL || ""}/install و کد اتصالم اینه: ${code}»` +
      again);
    return;
  }
  if (text === "/status") {
    const user = await env.DB.prepare("SELECT * FROM users WHERE telegram_id = ?")
      .bind(telegramId).first();
    if (user && user.status === "paired_unconfirmed") {
      await tgSend(env, chatId, "⏳ جفت‌سازی انجام شده ولی هنوز در چت اصلی Muse خودت تأییدش نکردی؛ تا تأیید نکنی هیچ پیامی پردازش نمی‌شه.");
    } else if (!user || user.status !== "connected") {
      await tgSend(env, chatId, "هنوز وصل نیستی. با /connect شروع کن.");
    } else {
      const pending = await env.DB.prepare(
        "SELECT COUNT(*) AS c FROM messages WHERE telegram_id = ? AND status IN ('queued','claimed')"
      ).bind(telegramId).first();
      const last = user.last_poll_at
        ? new Date(user.last_poll_at * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC"
        : "هنوز نه";
      await tgSend(env, chatId,
        `✅ وصلی.\nپیام در صف: ${pending.c}\nآخرین بررسی Muse تو: ${last}`);
    }
    return;
  }
  if (text === "/disconnect") {
    await purgeUserQueue(env, telegramId, chatId);
    await env.DB.prepare(
      "UPDATE users SET status = 'revoked', api_key_hash = NULL, peek_key_hash = NULL, pairing_hash = NULL WHERE telegram_id = ?"
    ).bind(telegramId).run();
    await tgSend(env, chatId, "اتصال قطع شد. هر وقت خواستی با /connect دوباره وصل شو.");
    return;
  }
  if (!text) {
    await tgSend(env, chatId, "فعلاً فقط پیام متنی می‌تونم به Muse‌ت برسونم.");
    return;
  }
  const res = await queueMessage(env, telegramId, chatId, msg.message_id, text);
  if (res.ok) {
    await tgSend(env, chatId, "📩 رسید به Muse‌ت؛ جوابش همین‌جا میاد.");
  } else if (res.reason === "unconfirmed") {
    await tgSend(env, chatId, "⏳ هنوز اتصال رو در چت اصلی Muse خودت تأیید نکردی؛ پیامت صف نشد. اول اونجا تأیید کن، بعد دوباره بفرست.");
  } else if (res.reason === "not_connected") {
    await tgSend(env, chatId, "هنوز به Muse خودت وصل نیستی.\n\n" + HELP_FA);
  } else if (res.reason === "queue_full") {
    await tgSend(env, chatId, "صف پیام‌هات پره؛ صبر کن Muse‌ت اینا رو جواب بده بعد بفرست.");
  } else {
    await tgSend(env, chatId, "امروز به سقف پیام رسیدی؛ فردا دوباره امتحان کن.");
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
        await handleTelegramUpdate(env, update);
        await env.DB.prepare(
          "INSERT OR IGNORE INTO seen_updates (update_id, at) VALUES (?, ?)"
        ).bind(update.update_id, now()).run();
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
          "SELECT id, text, tg_message_id, created_at FROM messages WHERE telegram_id = ? AND status = 'queued' ORDER BY created_at ASC LIMIT 5"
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
            claimed.push({ id: row.id, text: row.text, claim_token: token, created_at: row.created_at });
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
        const sent = await tgSend(env, user.chat_id, text);
        return json({ ok: true, delivered: sent.ok && !sent.relayed, queued_for_relay: !!sent.relayed, delivery_note: sent.skipped || sent.error || undefined });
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
        const body = await req.json().catch(() => ({}));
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
          const t = now();
          await env.DB.prepare(
            "UPDATE outbound SET status='queued', claim_token=NULL WHERE status='claimed' AND claimed_at < ?"
          ).bind(t - 300).run();
          const rows = await env.DB.prepare(
            "SELECT id, chat_id, text FROM outbound WHERE status='queued' AND COALESCE(next_attempt_at, 0) <= ? ORDER BY created_at ASC LIMIT 20"
          ).bind(t).all();
          const claimed = [];
          for (const row of rows.results || []) {
            const token = randomToken("oclm_");
            const upd = await env.DB.prepare(
              "UPDATE outbound SET status='claimed', claim_token=?, claimed_at=?, attempts=attempts+1 WHERE id=? AND status='queued'"
            ).bind(token, t, row.id).run();
            if (upd.meta && upd.meta.changes === 1) claimed.push({ ...row, claim_token: token });
          }
          return json({ ok: true, messages: claimed });
        }
        if (path === "/admin/outbound/ack" && req.method === "POST") {
          const okSend = body.ok === true;
          const upd = await env.DB.prepare(
            okSend
              ? "UPDATE outbound SET status='sent', text='', sent_at=? WHERE id=? AND status='claimed' AND claim_token=?"
              : "UPDATE outbound SET status=CASE WHEN attempts>=8 THEN 'failed' ELSE 'queued' END, claim_token=NULL, last_error=?, next_attempt_at=? + attempts*60 WHERE id=? AND status='claimed' AND claim_token=?"
          ).bind(...(okSend ? [now(), body.id, body.claim_token]
                            : [String(body.error || "send_failed").slice(0, 200), now(), body.id, body.claim_token])).run();
          if (!upd.meta || upd.meta.changes !== 1) return json({ ok: false, error: "claim_mismatch" }, 409);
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
