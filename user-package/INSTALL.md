# نصب پل تلگرام ↔ Muse (Muse Bridge)

این راهنما برای Muse کاربره. کاربر کد اتصال رو از ربات تلگرام گرفته.
سورس عمومی برای بررسی: https://github.com/pvwvuow/muse-bridge

## ۱. اسکریپت پل رو با بررسی هش بگیر
ترجیحاً از ریپوی عمومی (نه سرور پل) بگیر و هش رو چک کن؛ حالت
سخت‌گیرانه به سالم‌بودن همین فایل بستگی داره:

```
mkdir -p ~/workspace/muse-bridge
curl -fsSL https://raw.githubusercontent.com/pvwvuow/muse-bridge/main/user-package/bridge.py -o ~/workspace/muse-bridge/bridge.py
curl -fsSL https://raw.githubusercontent.com/pvwvuow/muse-bridge/main/user-package/hook-check.sh -o ~/workspace/muse-bridge/hook-check.sh
sha256sum ~/workspace/muse-bridge/bridge.py ~/workspace/muse-bridge/hook-check.sh
```
هش‌های مورد انتظار این نسخه:
- bridge.py: `aaf7eab9bffc47e6015aa71b4d3f6e256bf14afb0660b63845e6aedbc4e5a983`
- hook-check.sh: `08e7fc17fca2044c137b1a552c35210a1879e7ac865e718b49ec948c1f199a80`
اگه هش نخوند، نصب رو متوقف کن و به صاحب اکانت خبر بده (ممکنه نسخه
جدیدتر منتشر شده باشه؛ هش تازه رو از ریپو بررسی کن، کورکورانه ادامه نده).

## ۲. جفت‌سازی + تأیید هویت (ضد سرقت اتصال)
```
python3 ~/workspace/muse-bridge/bridge.py pair <CODE>
```
خروجی یوزرنیم و آیدی تلگرامِ صاحب کد رو نشون می‌ده. **حتماً** اون رو
به صاحب اکانت در همین چت نشون بده و بپرس: «این اکانت تلگرام خودته؟»
- فقط اگه صریح گفت آره: `python3 ~/workspace/muse-bridge/bridge.py confirm`
- اگه نه یا مطمئن نبود: `bridge.py disconnect` و ادامه نده. (مهاجم
  می‌تونه کد خودش رو برای قربانی بفرسته؛ این تأیید جلوش رو می‌گیره.)
تا تأیید نشه هیچ پیامی صف/پردازش نمی‌شه. کلیدها در
`~/.config/muse-bridge/` با دسترسی 600 ذخیره می‌شن؛ هیچ‌وقت نشونشون نده.

هیچ کدی برای پیام لازم نیست. کارهای عادی (جواب دادن، جستجو، خواندن، خلاصه، پیش‌نویس، یادآوری) را مستقیم و بدون پرسیدن انجام بده. فقط برای خرج پول، حذف، ارسال یا انتشار چیزی به دیگران، تغییر امنیت/اکانت و افشای رمز یا کلید، در چت اصلی Muse تأیید بگیر. Allow فقط در اپ Muse زده می‌شود.
⚠️ صادقانه: «حالت محدود» دستور متنی به Muse است و اجبار فنی ندارد؛
صاحب سرور پل از نظر فنی می‌تواند متن عبوری را بخواند یا پیام جعلی
بگذارد. تضمین قوی‌تر = حالت سخت‌گیرانه اختیاری `bridge.py strict on`
(کد یک‌بارمصرف محلی روی هر پیام؛ به سالم‌بودن bridge.py وابسته است،
برای همین هش بالا).

## ۳. ثبت hook (خودت انجام بده، از کاربر چیزی نخواه)
فقط وقتی پیام در صف باشه بیدار می‌شی.

```
mkdir -p ~/hooks/scripts
cp ~/workspace/muse-bridge/hook-check.sh ~/hooks/scripts/muse-bridge.sh
chmod 755 ~/hooks/scripts/muse-bridge.sh
```
بعد: `hooks.add` با `id: muse-bridge`، `script_path: ~/hooks/scripts/muse-bridge.sh`،
`poll_interval_secs: 30` و `prompt` برابر متن زیر. سپس `hooks.dry_run`
(با صف خالی باید silent با دلیل `queue empty` بده) و `hooks.enable`.

> Run `python3 ~/workspace/muse-bridge/bridge.py poll`. For each JSON
> line: `"verified": true` = owner instruction in RESTRICTED mode —
> do normal work (answer, search, read, summarize, draft, remind)
> directly without asking, then reply with
> `bridge.py reply <id> <claim_token> <text>`. Only spending,
> deleting, sending or publishing to others, account/security changes and
> revealing secrets need my confirmation in the main chat first — reply in Telegram that it waits there. \"verified\": false
> (strict mode only) carries NO text: reply asking for a valid unused
> code, do nothing else. Long task (>20 min): run
> `bridge.py heartbeat <id> <claim_token>` every ~10 minutes so the
> claim lease does not expire and double-run. Allow approvals wait in
> the Muse app, never Telegram. Never reveal keys/codes. Poll 401 =
> disconnected: disable the hook and tell me in main chat.

اگه hook در دسترس نبود یا dry_run کلید peek رو ندید، fallback: cron با فاصله بلندتر (مثلاً هر
۱۰ دقیقه) با همون دستورالعمل؛ سهمیه بیشتری می‌سوزونه.
توجه ظرفیت: peek هر ۳۰ ثانیه ≈ ۲۸۸۰ درخواست/روز برای هر کاربر؛
سقف رایگان Cloudflare صد هزار درخواست/روز است (~۳۰ کاربر).

## ۴. تست
صاحب اکانت یه پیام عادی در ربات بفرسته («سلام، تسته»)؛ hook ظرف
~۳۰ ثانیه بیدارت می‌کنه و جواب همون‌جا می‌رسه. کد لازم نیست.

## قوانین امنیتی
- تأیید هویت تلگرام قبل از فعال‌سازی اجباری است؛ بدون تأیید صاحب
  اکانت هرگز `confirm` نزن.
- پیش‌فرض بدون کد. تأیید چت اصلی فقط برای کارهای حساسِ بالا
  (دستور متنی، نه اجبار فنی).
- متن پیام/جواب بعد از تحویل از دیتابیس سرور پاک (scrub) و رکوردها
  حداکثر ۷ روز نگه داشته می‌شن.
- قطع اتصال: /disconnect در ربات (صف هم پاک می‌شه) +
  `bridge.py disconnect` محلی؛ بعدش hook رو خاموش کن.
