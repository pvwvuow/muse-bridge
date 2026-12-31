# Muse Bridge — پل معکوس تلگرام ↔ Muse کاربر

ساخته‌شده 2026-12-31 به دستور محمد (مدل تصویب‌شده 2026-12-29).
کاربر Muse خودش رو از داخل به سرور ما وصل می‌کنه؛ ربات هیچ‌وقت وارد
اکانت Muse کاربر نمی‌شه و هیچ رمز/کوکی/توکن Muse به سمت ما نمیاد.
تأییدهای Allow فقط داخل اپ Muse زده می‌شن.

## وضعیت زنده
- Worker: https://muse-bridge.stagmusic4.workers.dev (اکانت Cloudflare
  stagmusic4، جدا از kiara-vocab-bot؛ هیچ سرویس زنده‌ای دست نخورده)
- D1: `muse-bridge` (<database-id>)
- `GET /health` → ok، `bot_configured:true`، `outbound_mode:"relay"`
- سکرت ست‌شده: `ADMIN_SECRET` (مقدارش فقط در `.admin-secret` محلی،
  mode 600، در گیت نیست)
- تست زنده سرتاسری انجام شد: issue-code → pair با bridge.py →
  simulate-message → poll/claim → reply → poll خالی. کاربرهای تستی پاک شدن.

## معماری
```
تلگرام کاربر ──/connect──► Worker ──کد ۱۵دقیقه‌ای (هش‌شده در D1)
Muse کاربر ──POST /api/pair {code}──► کلید API (یک بار، هش‌شده ذخیره)
تلگرام کاربر ──پیام──► صف D1 ──GET /api/poll (claim + lease ۱۰دقیقه)──► Muse کاربر
Muse کاربر ──POST /api/reply──► Worker ──sendMessage──► تلگرام کاربر
```
- ایزولاسیون کامل per-user؛ claim اتمیک + poll-session برای پاسخ گم‌شده؛
  claim کهنه بعد از lease برمی‌گرده به صف؛ صف حداکثر ۲۰، سقف روزانه ۲۰۰،
  پیام صف بعد از ۷ روز expire؛ /disconnect و /api/disconnect ابطال فوری.
- دستورهای ربات: /start /help /connect /status /disconnect (فارسی).
- پکیج کاربر: `user-package/` (bridge.py + INSTALL.md + SKILL.md +
  CONNECTOR.md)؛ روی Worker هم سرو می‌شه: `/install` و `/bridge.py`.
  Muse کاربر هر ۲ دقیقه poll می‌کنه (cron) و پیام رو مثل دستور صاحب
  اکانت در Muse اصلی انجام می‌ده.

## cutover انجام شد: @Aimuse_Aibot (2026-12-31)
محمد گفت پل روی همین ربات @Aimuse_Aibot راه بیفته («همین روبات AI Muse
AI bot رو میگم… همه چیز رو روی این راه انداز»). انجام شد با
`python3 scripts/cutover_aimuse.py`:
- توکن ربات در Secure Vault می‌مونه و هرگز استخراج نشد؛ Worker توکن نداره.
- WEBHOOK_SECRET تصادفی ساخته و با wrangler secret ست شد؛
  ALLOW_SIMULATE="0"؛ deploy نسخه df90a0cd؛ setWebhook به
  https://muse-bridge.stagmusic4.workers.dev/tg/webhook (فقط message).
- خروجی رله‌ایه: Worker جواب‌ها رو در جدول outbound صف می‌کنه؛
  `scripts/outbound_sender.py --loop` روی VM هر ۲۰ ثانیه poll می‌کنه،
  با surrogate Vault می‌فرسته و ack می‌کنه (claim/lease، حداکثر ۵ تلاش).
  sender حالا سرویس systemd مهمانه: `muse-bridge-sender.service`
  (واحد canonical در `systemd/`، نصب با
  `scripts/install_sender_service.sh`، `Restart=on-failure`،
  `WantedBy=default.target`؛ مدیر کاربر در این runtime bus نداره،
  برای همین system manager). بعد از جایگزینی VM، cron بازیابی
  `muse-bridge-sender-recovery` هر ۳۰ دقیقه واحد رو از workspace
  دوباره نصب و سرویس رو روشن می‌کنه و تک‌نمونه بودنش رو چک می‌کنه؛
  یعنی بازیابی بعد از replacement حداکثر ~۳۰ دقیقه طول می‌کشه،
  نه فوری. لاگ: `journalctl -u muse-bridge-sender.service`.
- تست زنده: پیام /start معلق محمد  از webhook رسید،
  جواب HELP در صف رفت و sender فرستاد (outbound status=sent).
  تست چت نامعتبر هم claim/ack-failure/requeue رو ثابت کرد و پاک شد.
- پست کانال @AImuse_ir دست نخورده: webhook فقط آپدیت چت خصوصی می‌گیره،
  sendPhoto/sendMessage کانال مثل قبل با post.py کار می‌کنه.
- مالک هم مثل بقیه باید Muse خودش رو با /connect وصل کنه؛ fast-path
  جداگانه‌ای برای owner نیست.
- rollback: `python3 scripts/cutover_aimuse.py --rollback` (deleteWebhook).
- تست با اکانت دوم: در @Aimuse_Aibot دستور /connect، متن آماده رو به
  Muse اکانت دوم بفرست، بعد پیام بفرست؛ جواب حداکثر ~۲ دقیقه بعد میاد.

## توسعه
- تست: `node --test test/bridge.test.mjs` (۹ تست: pairing، auth،
  claim/ack، lease، poll-session، ایزولاسیون دو کاربر، webhook تلگرام،
  dedupe، disconnect، admin)
- بعد از ویرایش user-package: `python3 scripts/gen-assets.py`
- deploy: `npx wrangler deploy` (سکرت‌ها دست نمی‌خورن)
- اسکیما: `schema.sql`؛ روی D1 زنده ستون claim_session با ALTER اضافه شد.

## کد یک‌بارمصرف (OTP) — ضد جعل دستور (2026-12-31)
اعتراض درست Axiom و محمد: صاحب سرور پل می‌توانست پیام جعلی در صف
کاربر بگذارد و Muse کاربر آن را دستور صاحب اکانت بداند. فیکس:
- هنگام pair، `bridge.py` روی ماشین کاربر ۱۰۰ کد یک‌بارمصرف می‌سازد،
  یک بار چاپ می‌کند تا صاحب اکانت ذخیره کند، و فقط هش SHA-256 آن‌ها
  را محلی (mode 600) نگه می‌دارد. سرور لیست یا هش‌ها را هرگز نمی‌گیرد.
- هر پیام تلگرامی باید با کد استفاده‌نشده شروع شود: `<CODE> <task>`.
  poll قبل از رسیدن متن به Muse کد را محلی بررسی و می‌سوزاند؛
  پیام بدون کد/غلط/تکراری رد می‌شود و متنش اصلاً به Muse داده نمی‌شود.
- ۵ کد غلط پیاپی = قفل ۱۰ دقیقه‌ای؛ زیر ۱۰ کد هشدار؛
  `bridge.py refill` دسته جدید (قبلی باطل)؛ `bridge.py disconnect`
  کلید و کدهای محلی را پاک می‌کند.
- تست: `test/test_bridge_otp.py` (۱۱ تست) + تست‌های Worker.

### مدل اعتماد و محدودیت‌های صادقانه
- صاحب سرور نمی‌تواند دستور جعلی بفرستد (کدها را ندارد).
- صاحب سرور متن پیام و جواب عبوری را می‌تواند بخواند و می‌تواند
  سرویس را قطع کند (DoS). رمز/کوکی/توکن Muse هرگز به سرور نمی‌رسد.
- کار حساس (حذف، خرج، ارسال بیرونی، افشای راز) حتی با کد معتبر در
  چت اصلی Muse تأیید می‌شود؛ Allow فقط در اپ Muse.
- سورس عمومی برای بررسی: https://github.com/pvwvuow/muse-bridge
