import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import worker from "../src/index.js";

// Minimal D1 adapter over node:sqlite, same surface the Worker uses.
function makeEnv(extra = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  const DB = {
    prepare(sql) {
      let args = [];
      const stmt = {
        bind(...a) { args = a.map((v) => (v === undefined ? null : v)); return stmt; },
        async first() { return db.prepare(sql).get(...args) || null; },
        async all() { return { results: db.prepare(sql).all(...args) }; },
        async run() {
          const r = db.prepare(sql).run(...args);
          return { meta: { changes: Number(r.changes) } };
        },
      };
      return stmt;
    },
  };
  return { DB, ADMIN_SECRET: "test-admin", ALLOW_SIMULATE: "1", PUBLIC_BASE_URL: "https://bridge.test", ...extra, _db: db };
}

const call = (env, method, path, { body, headers = {} } = {}) =>
  worker.fetch(new Request("https://bridge.test" + path, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: body ? JSON.stringify(body) : undefined,
  }), env);

async function pairUser(env, telegramId) {
  const issued = await (await call(env, "POST", "/admin/issue-code", {
    body: { telegram_id: telegramId }, headers: { "x-admin-secret": "test-admin" },
  })).json();
  assert.equal(issued.ok, true);
  const paired = await (await call(env, "POST", "/api/pair", { body: { code: issued.code } })).json();
  assert.equal(paired.ok, true);
  assert.match(paired.api_key, /^mbk_/);
  assert.equal(paired.status, "paired_unconfirmed");
  const conf = await (await call(env, "POST", "/api/confirm", {
    body: {}, headers: { authorization: `Bearer ${paired.api_key}` },
  })).json();
  assert.equal(conf.ok, true);
  return paired.api_key;
}

test("health", async () => {
  const env = makeEnv();
  const r = await (await call(env, "GET", "/health")).json();
  assert.equal(r.ok, true);
  assert.equal(r.bot_configured, false);
});

test("pairing: code works once, wrong/expired rejected, key hashed at rest", async () => {
  const env = makeEnv();
  const key = await pairUser(env, 111);
  // code reuse: issue another then try old flow — pairing_hash cleared after pair
  const rows = env._db.prepare("SELECT * FROM users WHERE telegram_id=111").all();
  assert.equal(rows[0].status, "connected");
  assert.equal(rows[0].pairing_hash, null);
  assert.ok(!rows[0].api_key_hash.includes(key), "raw key must not be stored");
  const bad = await call(env, "POST", "/api/pair", { body: { code: "ZZZZ-ZZZZ" } });
  assert.equal(bad.status, 401);
  // expired code
  const issued = await (await call(env, "POST", "/admin/issue-code", {
    body: { telegram_id: 222 }, headers: { "x-admin-secret": "test-admin" },
  })).json();
  env._db.prepare("UPDATE users SET pairing_exp = 1 WHERE telegram_id=222").run();
  const expired = await call(env, "POST", "/api/pair", { body: { code: issued.code } });
  assert.equal(expired.status, 401);
});

test("auth rejection: no key / wrong key / revoked key", async () => {
  const env = makeEnv();
  const key = await pairUser(env, 111);
  assert.equal((await call(env, "GET", "/api/poll")).status, 401);
  assert.equal((await call(env, "GET", "/api/poll", { headers: { authorization: "Bearer mbk_wrong" } })).status, 401);
  const ok = await call(env, "GET", "/api/poll", { headers: { authorization: `Bearer ${key}` } });
  assert.equal(ok.status, 200);
  await call(env, "POST", "/api/disconnect", { headers: { authorization: `Bearer ${key}` } });
  assert.equal((await call(env, "GET", "/api/poll", { headers: { authorization: `Bearer ${key}` } })).status, 401);
});

test("queue claim/ack: claim once, reply once, no duplicates", async () => {
  const env = makeEnv();
  const key = await pairUser(env, 111);
  const auth = { authorization: `Bearer ${key}` };
  const sim = await (await call(env, "POST", "/admin/simulate-message", {
    body: { telegram_id: 111, text: "سلام، یه تسک دارم" }, headers: { "x-admin-secret": "test-admin" },
  })).json();
  assert.equal(sim.ok, true);
  const poll1 = await (await call(env, "GET", "/api/poll", { headers: auth })).json();
  assert.equal(poll1.messages.length, 1);
  const m = poll1.messages[0];
  assert.equal(m.text, "سلام، یه تسک دارم");
  // second poll must not re-deliver a claimed message
  const poll2 = await (await call(env, "GET", "/api/poll", { headers: auth })).json();
  assert.equal(poll2.messages.length, 0);
  // wrong claim token rejected
  const wrong = await call(env, "POST", "/api/reply", {
    body: { id: m.id, claim_token: "clm_nope", text: "جواب" }, headers: auth,
  });
  assert.equal(wrong.status, 409);
  const reply = await (await call(env, "POST", "/api/reply", {
    body: { id: m.id, claim_token: m.claim_token, text: "انجام شد ✅" }, headers: auth,
  })).json();
  assert.equal(reply.ok, true);
  assert.equal(reply.delivered, false); // relay mode: queued, not direct
  assert.equal(reply.queued_for_relay, true);
  // double reply is idempotent: ok, no second send
  const again = await (await call(env, "POST", "/api/reply", {
    body: { id: m.id, claim_token: m.claim_token, text: "دوباره" }, headers: auth,
  })).json();
  assert.equal(again.ok, true);
  assert.equal(again.already_replied, true);
  // delivered text scrubbed (retention)
  const row = env._db.prepare("SELECT text, reply_text FROM messages WHERE id=?").get(m.id);
  assert.equal(row.text, ""); assert.equal(row.reply_text, null);
});

test("stale claim is requeued after lease", async () => {
  const env = makeEnv();
  const key = await pairUser(env, 111);
  const auth = { authorization: `Bearer ${key}` };
  await call(env, "POST", "/admin/simulate-message", {
    body: { telegram_id: 111, text: "x" }, headers: { "x-admin-secret": "test-admin" },
  });
  const p1 = await (await call(env, "GET", "/api/poll", { headers: auth })).json();
  assert.equal(p1.messages.length, 1);
  env._db.prepare("UPDATE messages SET claimed_at = claimed_at - 100000, lease_until = lease_until - 100000").run();
  const p2 = await (await call(env, "GET", "/api/poll", { headers: auth })).json();
  assert.equal(p2.messages.length, 1);
  assert.notEqual(p2.messages[0].claim_token, p1.messages[0].claim_token);
});

test("isolation: two users never see each other's messages", async () => {
  const env = makeEnv();
  const keyA = await pairUser(env, 111);
  const keyB = await pairUser(env, 222);
  await call(env, "POST", "/admin/simulate-message", {
    body: { telegram_id: 111, text: "برای A" }, headers: { "x-admin-secret": "test-admin" },
  });
  const pollB = await (await call(env, "GET", "/api/poll", { headers: { authorization: `Bearer ${keyB}` } })).json();
  assert.equal(pollB.messages.length, 0);
  const pollA = await (await call(env, "GET", "/api/poll", { headers: { authorization: `Bearer ${keyA}` } })).json();
  assert.equal(pollA.messages.length, 1);
  // B cannot reply to A's message even with A's claim token
  const cross = await call(env, "POST", "/api/reply", {
    body: { id: pollA.messages[0].id, claim_token: pollA.messages[0].claim_token, text: "هک" },
    headers: { authorization: `Bearer ${keyB}` },
  });
  assert.equal(cross.status, 409);
});

test("telegram webhook: /connect issues code, message queues, dedupe, secret check", async () => {
  const sent = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes("api.telegram.org")) {
      sent.push(JSON.parse(opts.body));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return origFetch(url, opts);
  };
  try {
    const env = makeEnv({ BOT_TOKEN: "test-token", WEBHOOK_SECRET: "whsec" });
    const upd = (id, text) => ({
      update_id: id,
      message: { message_id: id, chat: { id: 555, type: "private" }, from: { id: 555, username: "tester" }, text },
    });
    // wrong webhook secret
    assert.equal((await call(env, "POST", "/tg/webhook", { body: upd(1, "/connect") })).status, 403);
    const wh = { "x-telegram-bot-api-secret-token": "whsec" };
    await call(env, "POST", "/tg/webhook", { body: upd(1, "/connect"), headers: wh });
    const codeMsg = sent.find((s) => s.text.includes("کد اتصالم:"));
    assert.ok(codeMsg, "pairing code message sent");
    const code = codeMsg.text.match(/کد اتصالم: ([A-Z2-9]{4}-[A-Z2-9]{4})/)[1];
    assert.ok(sent.some((s) => s.text.includes("@tester")), "identity shown in first message");
    // duplicate update deduped
    const dup = await (await call(env, "POST", "/tg/webhook", { body: upd(1, "/connect"), headers: wh })).json();
    assert.equal(dup.deduped, true);
    // pair via API: unconfirmed first — message must NOT queue
    const paired = await (await call(env, "POST", "/api/pair", { body: { code } })).json();
    assert.equal(paired.ok, true);
    assert.equal(paired.username, "tester");
    assert.equal(paired.confirmation_required, true);
    await call(env, "POST", "/tg/webhook", { body: upd(20, "قبل تأیید"), headers: wh });
    assert.equal((await call(env, "GET", "/api/poll", {
      headers: { authorization: `Bearer ${paired.api_key}` },
    })).status, 401);
    const conf = await (await call(env, "POST", "/api/confirm", {
      body: {}, headers: { authorization: `Bearer ${paired.api_key}` },
    })).json();
    assert.equal(conf.ok, true);
    await call(env, "POST", "/tg/webhook", { body: upd(2, "یه کار برام انجام بده"), headers: wh });
    const poll = await (await call(env, "GET", "/api/poll", {
      headers: { authorization: `Bearer ${paired.api_key}` },
    })).json();
    assert.equal(poll.messages.length, 1);
    assert.equal(poll.messages[0].text, "یه کار برام انجام بده");
    // reply delivered to telegram
    const reply = await (await call(env, "POST", "/api/reply", {
      body: { id: poll.messages[0].id, claim_token: poll.messages[0].claim_token, text: "چشم ✅" },
      headers: { authorization: `Bearer ${paired.api_key}` },
    })).json();
    assert.equal(reply.delivered, true);
    assert.ok(sent.some((s) => s.chat_id === 555 && s.text === "چشم ✅"));
    // /disconnect revokes
    await call(env, "POST", "/tg/webhook", { body: upd(3, "/disconnect"), headers: wh });
    assert.equal((await call(env, "GET", "/api/poll", {
      headers: { authorization: `Bearer ${paired.api_key}` },
    })).status, 401);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("admin endpoints require secret; simulate can be disabled", async () => {
  const env = makeEnv();
  assert.equal((await call(env, "POST", "/admin/issue-code", { body: { telegram_id: 1 } })).status, 401);
  const env2 = makeEnv({ ALLOW_SIMULATE: "0" });
  const r = await call(env2, "POST", "/admin/simulate-message", {
    body: { telegram_id: 1, text: "x" }, headers: { "x-admin-secret": "test-admin" },
  });
  assert.equal(r.status, 403);
});

test("poll session: lost response retry returns same claimed set", async () => {
  const env = makeEnv();
  const key = await pairUser(env, 111);
  await call(env, "POST", "/admin/simulate-message", {
    body: { telegram_id: 111, text: "x" }, headers: { "x-admin-secret": "test-admin" },
  });
  const h = { authorization: `Bearer ${key}`, "x-poll-session": "sess-1" };
  const p1 = await (await call(env, "GET", "/api/poll", { headers: h })).json();
  const p2 = await (await call(env, "GET", "/api/poll", { headers: h })).json();
  assert.equal(p1.messages.length, 1);
  assert.equal(p2.messages.length, 1);
  assert.equal(p2.messages[0].id, p1.messages[0].id);
  assert.equal(p2.messages[0].claim_token, p1.messages[0].claim_token);
  const p3 = await (await call(env, "GET", "/api/poll", {
    headers: { authorization: `Bearer ${key}`, "x-poll-session": "sess-2" },
  })).json();
  assert.equal(p3.messages.length, 0);
});

test("outbound relay: reply queued, sender claims and acks", async () => {
  const env = makeEnv();
  const key = await pairUser(env, 111);
  const auth = { authorization: `Bearer ${key}` };
  await call(env, "POST", "/admin/simulate-message", {
    body: { telegram_id: 111, text: "hi" }, headers: { "x-admin-secret": "test-admin" },
  });
  const poll = await (await call(env, "GET", "/api/poll", { headers: auth })).json();
  const m = poll.messages[0];
  await call(env, "POST", "/api/reply", {
    body: { id: m.id, claim_token: m.claim_token, text: "جواب رله" }, headers: auth,
  });
  assert.equal((await call(env, "GET", "/admin/outbound")).status, 401);
  const out = await (await call(env, "GET", "/admin/outbound", {
    headers: { "x-admin-secret": "test-admin" },
  })).json();
  const mine = out.messages.find((x) => x.text === "جواب رله");
  assert.ok(mine); assert.equal(mine.chat_id, 111);
  const badAck = await call(env, "POST", "/admin/outbound/ack", {
    body: { id: mine.id, claim_token: "nope", ok: true }, headers: { "x-admin-secret": "test-admin" },
  });
  assert.equal(badAck.status, 409);
  const ack = await (await call(env, "POST", "/admin/outbound/ack", {
    body: { id: mine.id, claim_token: mine.claim_token, ok: true }, headers: { "x-admin-secret": "test-admin" },
  })).json();
  assert.equal(ack.ok, true);
  const row = env._db.prepare("SELECT status FROM outbound WHERE id=?").get(mine.id);
  assert.equal(row.status, "sent");
});

test("outbound long-poll: holds when empty, returns fast on message", async () => {
  const env = makeEnv();
  const admin = { headers: { "x-admin-secret": "test-admin" } };
  // Empty queue: wait=1 holds ~1s then returns empty.
  let t0 = Date.now();
  const empty = await (await call(env, "GET", "/admin/outbound?wait=1", admin)).json();
  assert.equal(empty.messages.length, 0);
  assert.ok(Date.now() - t0 >= 900, "long-poll must hold when empty");
  // Message landing mid-hold returns immediately, well before wait=10.
  t0 = Date.now();
  const pending = call(env, "GET", "/admin/outbound?wait=10", admin)
    .then((r) => r.json());
  await new Promise((r) => setTimeout(r, 300));
  env._db.prepare(
    "INSERT INTO outbound (id, chat_id, text, status, created_at) VALUES ('ob_lp', 111, 'fast', 'queued', ?)"
  ).run(Math.floor(Date.now() / 1000));
  const got = await pending;
  assert.equal(got.messages.length, 1);
  assert.equal(got.messages[0].text, "fast");
  assert.ok(Date.now() - t0 < 3000, "long-poll must return on message, not at deadline");
  // wait is clamped: absurd values do not hang (message already claimed,
  // so this returns empty only after the 25s cap — just check auth path
  // with wait=0 stays instant).
  t0 = Date.now();
  const instant = await (await call(env, "GET", "/admin/outbound?wait=0", admin)).json();
  assert.equal(instant.messages.length, 0);
  assert.ok(Date.now() - t0 < 1000);
});

test("anti-hijack: unconfirmed pairing queues/polls/peeks nothing", async () => {
  const env = makeEnv({ WEBHOOK_SECRET: "whsec" });
  const issued = await (await call(env, "POST", "/admin/issue-code", {
    body: { telegram_id: 777, username: "victim" }, headers: { "x-admin-secret": "test-admin" },
  })).json();
  const paired = await (await call(env, "POST", "/api/pair", { body: { code: issued.code } })).json();
  assert.equal(paired.username, "victim");
  const auth = { authorization: `Bearer ${paired.api_key}` };
  assert.equal((await call(env, "GET", "/api/poll", { headers: auth })).status, 401);
  assert.equal((await call(env, "GET", "/api/peek", { headers: { authorization: `Bearer ${paired.peek_key}` } })).status, 401);
  const sim = await call(env, "POST", "/admin/simulate-message", {
    body: { telegram_id: 777, text: "attacker task" }, headers: { "x-admin-secret": "test-admin" },
  });
  assert.equal(sim.status, 409);
  await call(env, "POST", "/api/confirm", { body: {}, headers: auth });
  const peek0 = await (await call(env, "GET", "/api/peek", {
    headers: { authorization: `Bearer ${paired.peek_key}` },
  })).json();
  assert.deepEqual(peek0, { ok: true, pending: 0 });
  await call(env, "POST", "/admin/simulate-message", {
    body: { telegram_id: 777, text: "real task" }, headers: { "x-admin-secret": "test-admin" },
  });
  const peek1 = await (await call(env, "GET", "/api/peek", {
    headers: { authorization: `Bearer ${paired.peek_key}` },
  })).json();
  assert.equal(peek1.pending, 1);
  // peek token cannot poll
  assert.equal((await call(env, "GET", "/api/poll", {
    headers: { authorization: `Bearer ${paired.peek_key}` },
  })).status, 401);
});

test("heartbeat extends lease; no requeue while alive", async () => {
  const env = makeEnv();
  const key = await pairUser(env, 111);
  const auth = { authorization: `Bearer ${key}` };
  await call(env, "POST", "/admin/simulate-message", {
    body: { telegram_id: 111, text: "long" }, headers: { "x-admin-secret": "test-admin" },
  });
  const p1 = await (await call(env, "GET", "/api/poll", { headers: auth })).json();
  const m = p1.messages[0];
  env._db.prepare("UPDATE messages SET lease_until = lease_until - 1700").run();
  const hb = await (await call(env, "POST", "/api/heartbeat", {
    body: { id: m.id, claim_token: m.claim_token }, headers: auth,
  })).json();
  assert.equal(hb.ok, true);
  const p2 = await (await call(env, "GET", "/api/poll", { headers: auth })).json();
  assert.equal(p2.messages.length, 0);
});

test("webhook fail-closed without secret; dedupe only after success", async () => {
  const env = makeEnv(); // no WEBHOOK_SECRET
  const upd = { update_id: 1, message: { message_id: 1, chat: { id: 5, type: "private" }, from: { id: 5 }, text: "/start" } };
  assert.equal((await call(env, "POST", "/tg/webhook", { body: upd })).status, 503);
  const env2 = makeEnv({ WEBHOOK_SECRET: "s" });
  env2._db.exec("DROP TABLE outbound"); // force handler failure in relay send
  const r = await call(env2, "POST", "/tg/webhook", {
    body: upd, headers: { "x-telegram-bot-api-secret-token": "s" },
  });
  assert.equal(r.status, 500);
  const seen = env2._db.prepare("SELECT COUNT(*) AS c FROM seen_updates").get();
  assert.equal(seen.c, 0); // not marked seen -> Telegram retry works
});

test("disconnect purges queue; retention cleanup deletes old rows", async () => {
  const env = makeEnv();
  const key = await pairUser(env, 111);
  const auth = { authorization: `Bearer ${key}` };
  await call(env, "POST", "/admin/simulate-message", {
    body: { telegram_id: 111, text: "queued" }, headers: { "x-admin-secret": "test-admin" },
  });
  await call(env, "POST", "/api/disconnect", { headers: auth });
  const left = env._db.prepare("SELECT COUNT(*) AS c FROM messages WHERE telegram_id=111").get();
  assert.equal(left.c, 0);
  // retention: old done row deleted by cleanup on next poll
  const key2 = await pairUser(env, 222);
  env._db.prepare("INSERT INTO messages (id, telegram_id, text, status, created_at, replied_at) VALUES ('old',222,'','done',1,1)").run();
  await call(env, "GET", "/api/poll", { headers: { authorization: `Bearer ${key2}` } });
  assert.equal(env._db.prepare("SELECT COUNT(*) AS c FROM messages WHERE id='old'").get().c, 0);
});

test("/migrate gives migration guide text; /help mentions two-stage", async () => {
  const env = makeEnv({ WEBHOOK_SECRET: "whsec" }); // relay mode: replies queue in outbound
  const upd = (id, text) => ({
    update_id: id,
    message: { message_id: id, chat: { id: 777, type: "private" }, from: { id: 777, username: "migrator" }, text },
  });
  const wh = { "x-telegram-bot-api-secret-token": "whsec" };
  await call(env, "POST", "/tg/webhook", { body: upd(1, "/migrate"), headers: wh });
  await call(env, "POST", "/tg/webhook", { body: upd(2, "/help"), headers: wh });
  const rows = env._db.prepare("SELECT text FROM outbound WHERE chat_id=777").all();
  assert.ok(rows.some((r) => r.text.includes("MIGRATE.md")), "migration guide link sent");
  assert.ok(rows.some((r) => r.text.includes("تا وقتی نسخه شخصی تست نشده قطع نکن")), "keep old connection until tested");
  assert.ok(rows.some((r) => r.text.includes("نسخه شخصی")), "help mentions personal version, no slash");
});

test("managed bot: /mybot link, creation pending, ack, child webhook owner-only", async () => {
  const env = makeEnv({ WEBHOOK_SECRET: "whsec" });
  const wh = { "x-telegram-bot-api-secret-token": "whsec" };
  const upd = (id, text, from = 888) => ({
    update_id: id,
    message: { message_id: id, chat: { id: from, type: "private" }, from: { id: from, username: "ownerx" }, text },
  });
  await call(env, "POST", "/tg/webhook", { body: upd(1, "/mybot"), headers: wh });
  let rows = env._db.prepare("SELECT text, markup_json FROM outbound WHERE chat_id=888").all();
  assert.ok(rows.some((r) => (r.markup_json || "").includes("t.me/newbot/Aimuse_Aibot/ownerx_muse_bot")), "one-tap link");

  // Telegram managed_bot update -> pending for sender
  await call(env, "POST", "/tg/webhook", {
    body: { update_id: 2, managed_bot: { user: { id: 888, username: "ownerx" }, bot: { id: 424242, username: "ownerx_muse_bot" } } },
    headers: wh,
  });
  const pend = await (await call(env, "GET", "/admin/managed/pending", {
    headers: { "x-admin-secret": "test-admin" } })).json();
  assert.equal(pend.pending.length, 1);
  assert.equal(pend.pending[0].bot_id, 424242);

  // sender acks after setWebhook on child
  const ack = await (await call(env, "POST", "/admin/managed/ack", {
    body: { bot_id: 424242, owner_id: 888, username: "ownerx_muse_bot", webhook_secret: "childsecret" },
    headers: { "x-admin-secret": "test-admin" } })).json();
  assert.equal(ack.ok, true);

  // child webhook: wrong secret rejected, stranger rejected, owner /connect works
  assert.equal((await call(env, "POST", "/tg/child/424242", { body: upd(3, "/connect") })).status, 403);
  const cwh = { "x-telegram-bot-api-secret-token": "childsecret" };
  await call(env, "POST", "/tg/child/424242", { body: upd(4, "سلام", 999), headers: cwh });
  rows = env._db.prepare("SELECT text, bot_id FROM outbound WHERE chat_id=999").all();
  assert.ok(rows.some((r) => r.bot_id === 424242 && r.text.includes("شخصیه")), "stranger turned away via child bot");
  await call(env, "POST", "/tg/child/424242", { body: upd(5, "/connect"), headers: cwh });
  rows = env._db.prepare("SELECT text, bot_id FROM outbound WHERE chat_id=888").all();
  assert.ok(rows.some((r) => r.bot_id === 424242 && r.text.includes("کد اتصالم:")), "owner connect via child bot");
});

test("panel UX: menu callback, photo attachment, thinking edit, reply-photo", async () => {
  const env = makeEnv({ WEBHOOK_SECRET: "whsec" });
  const wh = { "x-telegram-bot-api-secret-token": "whsec" };
  const key = await pairUser(env, 111);
  const auth = { authorization: `Bearer ${key}` };
  const upd = (id, extra) => ({ update_id: id, message: {
    message_id: id, chat: { id: 111, type: "private" },
    from: { id: 111, username: "panel" }, ...extra } });

  // menu on /start + callback to status
  await call(env, "POST", "/tg/webhook", { body: upd(1, { text: "/start" }), headers: wh });
  let rows = env._db.prepare("SELECT markup_json FROM outbound WHERE chat_id=111").all();
  assert.ok(rows.some((r) => (r.markup_json || "").includes("menu:mybot")), "inline menu sent");
  assert.ok(rows.some((r) => (r.markup_json || "").includes("is_persistent")), "reply menu sent");
  assert.ok(rows.some((r) => (r.markup_json || "").includes('"style":"primary"')), "colored buttons");
  rows = env._db.prepare("SELECT text FROM outbound WHERE chat_id=111").all();
  assert.ok(!rows.some((r) => /\/(connect|mybot|status|migrate|disconnect)/.test(r.text)), "no slash commands in texts");
  // reply-keyboard button text works like the command
  await call(env, "POST", "/tg/webhook", { body: upd(9, { text: "📊 وضعیت" }), headers: wh });
  rows = env._db.prepare("SELECT text FROM outbound WHERE chat_id=111").all();
  assert.ok(rows.filter((r) => r.text.includes("وصلی")).length >= 1, "reply button status");
  await call(env, "POST", "/tg/webhook", { headers: wh, body: { update_id: 2,
    callback_query: { id: "cb1", from: { id: 111, username: "panel" },
      message: { message_id: 1, chat: { id: 111, type: "private" } }, data: "menu:status" } } });
  rows = env._db.prepare("SELECT kind, text FROM outbound WHERE chat_id=111").all();
  assert.ok(rows.some((r) => r.kind === "answer_callback"), "callback answered");
  assert.ok(rows.some((r) => r.text.includes("وصلی")), "status via menu");

  // photo in -> queued with attachment + thinking indicator
  await call(env, "POST", "/tg/webhook", { headers: wh, body: upd(3, {
    caption: "این چیه؟", photo: [{ file_id: "small", file_size: 100 },
                                 { file_id: "big", file_size: 5000 }] }) });
  rows = env._db.prepare("SELECT kind, text FROM outbound WHERE chat_id=111").all();
  assert.ok(rows.some((r) => r.text.includes("فکر می‌کنم")), "thinking indicator");
  const poll = await (await call(env, "GET", "/api/poll", { headers: auth })).json();
  const m = poll.messages[0];
  assert.equal(m.attachment.kind, "photo");
  assert.equal(m.attachment.file_id, "big");
  assert.equal(m.text, "این چیه؟");

  // sender uploads bytes; Muse downloads; reply edits thinking message
  const up = await worker.fetch(new Request(`https://bridge.test/admin/attachments/${m.id}`, {
    method: "POST", headers: { "x-admin-secret": "test-admin", "content-type": "image/jpeg" },
    body: new Uint8Array([1, 2, 3, 4]) }), env);
  assert.equal(up.status, 200);
  const dl = await worker.fetch(new Request(`https://bridge.test/api/file/${m.id}`,
    { headers: auth }), env);
  assert.equal(dl.status, 200);
  assert.deepEqual([...new Uint8Array(await dl.arrayBuffer())], [1, 2, 3, 4]);
  await call(env, "POST", "/api/reply", { headers: auth,
    body: { id: m.id, claim_token: m.claim_token, text: "یه عکسه" } });
  rows = env._db.prepare("SELECT kind, text, payload_json FROM outbound WHERE chat_id=111").all();
  assert.ok(rows.some((r) => r.kind === "edit" && r.text === "یه عکسه"), "reply edits thinking");
  const gone = await worker.fetch(new Request(`https://bridge.test/api/file/${m.id}`,
    { headers: auth }), env);
  assert.equal(gone.status, 404, "attachment scrubbed after reply");

  // reply-photo out
  await call(env, "POST", "/tg/webhook", { headers: wh, body: upd(4, { text: "عکس بفرست" }) });
  const poll2 = await (await call(env, "GET", "/api/poll", { headers: auth })).json();
  const m2 = poll2.messages[0];
  const rp = await worker.fetch(new Request("https://bridge.test/api/reply-photo", {
    method: "POST", headers: { ...auth, "content-type": "image/jpeg",
      "x-message-id": m2.id, "x-claim-token": m2.claim_token,
      "x-caption": encodeURIComponent("بفرما") },
    body: new Uint8Array([9, 9, 9]) }), env);
  assert.equal(rp.status, 200);
  rows = env._db.prepare("SELECT kind, text FROM outbound WHERE chat_id=111").all();
  assert.ok(rows.some((r) => r.kind === "photo" && r.text === "بفرما"), "photo reply queued");
});
