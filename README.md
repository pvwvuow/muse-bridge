# Muse Bridge — پل معکوس تلگرام ↔ Muse کاربر

ساخته‌شده 2026-12-31 به دستور محمد (مدل تصویب‌شده 2026-12-29).
کاربر Muse خودش رو از داخل به سرور ما وصل می‌کنه؛ ربات هیچ‌وقت وارد
اکانت Muse کاربر نمی‌شه و هیچ رمز/کوکی/توکن Muse به سمت ما نمیاد.
تأییدهای Allow فقط داخل اپ Muse زده می‌شن.

## مدل دو مرحله‌ای: شروع فوری، بعد نسخه شخصی 🏠

**مرحله ۱ — شروع فوری:** روی ربات و سرور ما وصل می‌شی (/connect)،
بدون هیچ راه‌اندازی و بدون BotFather. **مرحله ۲ — نسخه شخصی:**
هر وقت خواستی با `/migrate` در ربات، Muse خودت پل رو روی
Cloudflare و ربات شخصی خودت نصب و تست می‌کنه و بعد از سرور ما
جدا می‌شی ([MIGRATE.md](MIGRATE.md)). توکن ربات مشترک رو نمی‌شه
به یک کاربر تحویل داد، پس مهاجرت یعنی ربات شخصی خودت.

نصب مستقیم نسخه شخصی از اول هم ممکنه. دو راه:

**راه ۱ — Muse خودت نصبش می‌کنه (پیشنهادی):** متن
[SELFHOST.md](SELFHOST.md) رو به Muse خودت بده. خودش سورس رو
می‌گیره، روی Cloudflare تو deploy می‌کنه، سکرت‌ها و وب‌هوک رو ست
می‌کنه و وصلش می‌کنه. تو فقط ربات رو در @BotFather می‌سازی، ورود
Cloudflare رو تأیید می‌کنی و توکن ربات رو از مسیر امن می‌دی.

**راه ۲ — دکمه یک‌کلیکه Cloudflare:**

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/pvwvuow/muse-bridge)

دکمه ریپو رو روی اکانت تو کپی می‌کنه، دیتابیس D1 رو خودکار می‌سازه،
سکرت‌ها رو در صفحه راه‌اندازی ازت می‌گیره و deploy می‌کنه (اسکیما با
`npm run deploy` اعمال می‌شه). بعدش Muse تو باید وب‌هوک تلگرام رو
ست کنه و اتصال رو کامل کنه — مراحلش در [SELFHOST.md](SELFHOST.md)
قدم ۵ تا ۷ هست.

## ربات شخصی با یک تپ (Managed Bots) 🤖

مثل Peekaboo: کاربر داخل @Aimuse_Aibot دستور `/mybot` رو می‌زنه،
دکمه «ساخت ربات من» رو تپ می‌کنه، تلگرام ربات شخصی خودش رو می‌سازه
(بدون BotFather و بدون توکن دستی) و ما خودکار وصلش می‌کنیم:
وب‌هوک ربات فرزند روی همین Worker (`/tg/child/<bot_id>`)، صف و
pairing همون قبلی، جواب‌ها از ربات شخصی خودش. ربات فرزند فقط به
صاحبش جواب می‌ده. توکن فرزند در D1 ذخیره نمی‌شه؛ sender روی VM با
`getManagedBotToken` می‌گیرتش و در فایل mode 600 نگه می‌داره.
Bot Management Mode با `scripts/enable_managed_bots.py` فعال شد
(`setMySettings can_manage_bots` + وب‌هوک با `managed_bot`).
مهاجرت بعدی به Cloudflare خودش اختیاریه ([MIGRATE.md](MIGRATE.md))؛
اونجا توکن ربات شخصی خودش از مسیر امن به Worker خودش منتقل می‌شه.

## UX پنل: منو، فکرکردن، عکس و فایل 🎛️

- منوی دکمه‌ای رنگی (primary/success/danger) داخل پیام + منوی ثابت
  پایین صفحه (reply keyboard)؛ کاربر هیچ دستور اسلشی تایپ نمی‌کند و
  متن‌ها کوتاه‌اند. دستورها پنهان کار می‌کنند ولی جایی نوشته نمی‌شوند.
- دکمه‌ها: اتصال، ربات شخصی، وضعیت، نسخه
  شخصی، راهنما، قطع اتصال (callback_query).
- نشان «🤔 دارم فکر می‌کنم…» هنگام صف‌شدن پیام؛ جواب Muse همان
  پیام را ویرایش می‌کند (نه پیام اضافه) + chat action تایپینگ.
- عکس/فایل/صدا/ویدیو تا ۱۰ مگابایت: sender از تلگرام دانلود و در
  ذخیره chunked دیتابیس می‌گذارد، Muse کاربر با
  `bridge.py file <id> <out>` می‌گیردش؛ بعد از جواب پاک می‌شود.
- جواب عکسی: `bridge.py reply-photo <id> <claim> <path> [caption]`.
- **آینه امنیتی:** هر تبادل تلگرام در چت اصلی Muse صاحب اکانت ثبت
  می‌شود (یک پیام: «📨 تلگرام ساعت HH:MM — شما: … / پاسخ: …») تا همه
  کارهای انجام‌شده از تلگرام قابل مشاهده و ممیزی باشد؛ این ثبت فقط
  در چت اصلی خودش می‌ماند.
- جواب متنی می‌تواند دکمه لینکی و قالب HTML داشته باشد.

## وضعیت زنده
- Worker: https://muse-bridge.stagmusic4.workers.dev (اکانت Cloudflare
  stagmusic4، جدا از kiara-vocab-bot؛ هیچ سرویس زنده‌ای دست نخورده)
- D1: `muse-bridge` (6b212cf8-42d1-4302-ad37-0b1e0a2ec73d)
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
- تست زنده: پیام /start معلق محمد (chat 897738216) از webhook رسید،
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

## حالت پیش‌فرض بدون کد + حالت سخت‌گیرانه اختیاری (2026-12-31)
تصمیم محمد: «اصلاً نباید کد باشه، این‌جوری کاربر براش نمی‌صرفه».
- پیش‌فرض: هیچ کدی نیست. جفت‌سازی اکانت تلگرام را می‌بندد و پیام عادی
  دستور صاحب اکانت در «حالت محدود» است: کار عادی/خواندنی انجام می‌شود؛
  کار حساس/حالت‌تغییردهنده/بیرونی/خرج/حذف/راز اول در چت اصلی Muse
  تأیید می‌شود؛ Allow فقط در اپ Muse.
- محدودیت صادقانه: صاحب سرور از نظر فنی می‌تواند متن عبوری را بخواند،
  پیام جعلی در صف بگذارد یا سرویس را قطع کند؛ حالت محدود و تأیید
  چت اصلی Mitigation همین است و شفاف به کاربر گفته می‌شود.
- حالت سخت‌گیرانه اختیاری (`bridge.py strict on`، پیش‌فرض خاموش):
  ۱۰۰ کد یک‌بارمصرف محلی، هش‌ها فقط محلی (mode 600)، سرور لیست را
  نمی‌بیند، کد روی هر پیام، جعل دستور ممکن نیست؛ refill دسته جدید.
- تست: `test/test_bridge_otp.py` + `test/test_bridge_modes.py` + Worker.
- سورس عمومی: https://github.com/pvwvuow/muse-bridge

## فیکس‌های بررسی Claude (2026-12-31)
1. **تأیید pairing ضد سرقت:** pair فقط `paired_unconfirmed` می‌سازد و
   یوزرنیم/آیدی تلگرام را برمی‌گرداند؛ Muse کاربر باید آن را به صاحب
   اکانت نشان دهد و فقط با تأیید صریح `POST /api/confirm` بزند. تا
   تأیید: نه صف، نه poll، نه peek. کاربران قبلیِ connected دست نخورده‌اند.
2. **hook به‌جای cron:** `GET /api/peek` با توکن مخصوص هر کاربر
   (فقط تعداد) + `user-package/hook-check.sh` هر ~۳۰ ثانیه؛ Muse فقط
   وقتی پیام هست بیدار می‌شود. fallback کرون ۱۰دقیقه‌ای. ظرفیت:
   peek سی‌ثانیه‌ای ≈۲۸۸۰ درخواست/روز/کاربر، سقف رایگان CF صد هزار/روز.
3. **ارسال مستقیم:** کد آماده است (BOT_TOKEN secret → ارسال مستقیم،
   دو تلاش، بعد صف رله برای retry با backoff تا ۸ تلاش). ولی توکن در
   Secure Vault است و surrogate فقط روی api.telegram.org عوض می‌شود؛
   نمی‌شود آن را به wrangler secret تزریق کرد بدون استخراج توکن.
   تا وقتی محمد خودش توکن را با `wrangler secret put BOT_TOKEN` وارد
   نکند، رله + retry می‌ماند.
4. **باگ‌ها:** lease سی‌دقیقه‌ای + `/api/heartbeat` (کار طولانی دوباره
   اجرا نمی‌شود)، reply/ack ایدم‌پوتنت (retry جواب 409 نمی‌گیرد و
   دوباره ارسال نمی‌شود)، dedupe وب‌هوک فقط بعد از پردازش موفق +
   dedupe روی tg_message_id، بدون WEBHOOK_SECRET همه‌چیز رد (503)،
   /disconnect صف را پاک می‌کند، متن تحویل‌شده scrub و رکوردها حداکثر
   ۷ روز (cleanup در poll + کرون روزانه Worker).
5. **تست/مستندات:** تست Worker چهارده‌تا، OTP و mode سبز؛ scripts/ و
   systemd/ در ریپو؛ «حالت محدود» صریحاً دستور متنی بدون اجبار فنی
   معرفی می‌شود؛ نصب bridge.py از ریپوی عمومی با پین‌کردن SHA-256.
