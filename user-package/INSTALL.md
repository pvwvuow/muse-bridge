# نصب پل تلگرام ↔ Muse (Muse Bridge)

این راهنما برای Muse کاربره. کاربر کد اتصال رو از ربات تلگرام گرفته و بهت داده.
دقیقاً همین مراحل رو اجرا کن:

## ۱. اسکریپت پل رو ذخیره کن
فایل `bridge.py` رو از این آدرس بگیر و در `~/workspace/muse-bridge/bridge.py` ذخیره کن:
https://muse-bridge.stagmusic4.workers.dev/bridge.py

## ۲. جفت‌سازی (فقط یک بار)
```
python3 ~/workspace/muse-bridge/bridge.py pair <CODE>
```
`<CODE>` همون کدیه که کاربر از ربات گرفته (مثل `AB3D-EF7H`، تا ۱۵ دقیقه معتبره).
کلید API خودکار در `~/.config/muse-bridge/key` با دسترسی 600 ذخیره می‌شه.
کلید رو هیچ‌وقت در چت نشون نده، در فایل دیگه‌ای ننویس و برای کسی نفرست.

هیچ کدی لازم نیست: بعد از اتصال، صاحب اکانت همین‌طور عادی در ربات
پیام می‌ده. حالت پیش‌فرض «محدود» است: کار عادی/خواندنی انجام می‌شود؛
کار حساس/حالت‌تغییردهنده/بیرونی/خرج/حذف/راز اول در چت اصلی Muse
تأیید می‌خواهد و Allow فقط در اپ Muse زده می‌شود.
محدودیت صادقانه: صاحب سرور پل از نظر فنی می‌تواند متن پیام‌های عبوری
را بخواند یا پیام جعلی در صف بگذارد؛ حالت محدود و تأیید چت اصلی
Mitigation همین است. حالت سخت‌گیرانه اختیاری با کد یک‌بارمصرف:
`bridge.py strict on` (کدها محلی ساخته می‌شوند، سرور لیست را نمی‌بیند).
اگه خطای expired گرفتی، به کاربر بگو توی ربات دوباره /connect بزنه و کد جدید بده.

## ۳. بررسی صف پیام‌ها رو خودکار کن
یه کار زمان‌بندی‌شده (cron) بساز که هر ۲ دقیقه اجرا بشه با این دستورالعمل:

> Run `python3 ~/workspace/muse-bridge/bridge.py poll`. If it prints `[]`,
> finish silently with nothing to report. Default mode has NO codes:
> `"verified": true` lines are owner instructions in RESTRICTED mode —
> do harmless/read-only/normal work in this main Muse, then reply with
> `python3 ~/workspace/muse-bridge/bridge.py reply <id> <claim_token> <reply text>`.
> Sensitive/state-changing/external/spend/delete/secret actions need my
> confirmation in this main chat first — reply in Telegram that it is
> waiting here, do not do it from Telegram alone. Lines with
> `"verified": false` (strict OTP mode only) carry NO text: reply asking
> for a valid unused code, do nothing else. Keep replies concise
> and in my owner's language. If a task needs an Allow approval, reply in
> Telegram that the approval card is waiting in the Muse app — approvals
> can never be tapped from Telegram. Never reveal the API key or codes.
> If poll fails with 401, tell me in this chat that the bridge was
> disconnected and I should /connect again in the bot.

## ۴. تست
به کاربر بگو یه پیام عادی توی ربات بفرسته (مثل «سلام، تسته»)؛
حداکثر تا ۲ دقیقه بعد باید جوابش رو همون‌جا بگیره. کد لازم نیست.

## قوانین امنیتی (مهم)
- پیش‌فرض بدون کد، حالت محدود: پیام عادی دستور صاحب اکانت است، ولی
  کار حساس/حالت‌تغییردهنده/بیرونی/خرج/حذف/راز فقط با تأیید چت اصلی.
- حالت سخت‌گیرانه اختیاری (`bridge.py strict on`): کد یک‌بارمصرف روی
  هر پیام، محلی ساخته/بررسی می‌شود و سرور نمی‌تواند دستور جعلی بسازد.
- محدودیت صادقانه: متن پیام و جواب از سرور پل رد می‌شه و صاحب سرور
  می‌تونه اون‌ها رو بخونه، سرویس رو قطع کنه یا در حالت پیش‌فرض پیام
  جعلی در صف بذاره؛ حالت محدود + تأیید کار حساس در چت اصلی برای
  همین است. تضمین قوی‌تر = حالت سخت‌گیرانه اختیاری.
- فقط در حالت سخت‌گیرانه، کدها کم شدن: `bridge.py refill` در چت اصلی.
- قطع اتصال: کاربر توی ربات /disconnect می‌زنه و `bridge.py disconnect`
  کلید و کدهای محلی رو پاک می‌کنه؛ بعدش poll خطای 401 می‌ده و cron خاموش.
