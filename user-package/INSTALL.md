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
- hook-check.sh: `735392dda54ae3004815b3b2dfd68d218a67248f48f95ddfd8a870dc5d724aad`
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

هیچ کدی برای پیام لازم نیست. حالت پیش‌فرض «محدود» است: کار
عادی/خواندنی انجام می‌شود؛ کار حساس/حالت‌تغییردهنده/بیرونی/خرج/حذف/راز
اول در چت اصلی Muse تأیید می‌خواهد و Allow فقط در اپ Muse زده می‌شود.
⚠️ صادقانه: «حالت محدود» دستور متنی به Muse است و اجبار فنی ندارد؛
صاحب سرور پل از نظر فنی می‌تواند متن عبوری را بخواند یا پیام جعلی
بگذارد. تضمین قوی‌تر = حالت سخت‌گیرانه اختیاری `bridge.py strict on`
(کد یک‌بارمصرف محلی روی هر پیام؛ به سالم‌بودن bridge.py وابسته است،
برای همین هش بالا).

## ۳. بیدارشدن فقط وقتی پیام هست (hook، نه cron دوساعته)
cron هر ۲ دقیقه یعنی ~۷۲۰ بیدارشدن در روز و سوختن سهمیه. به‌جاش یه
hook بساز که اسکریپت سبک `hook-check.sh` رو هر ۳۰ ثانیه اجرا کنه؛
فقط وقتی پیام در صف هست Muse بیدار می‌شه (peek فقط تعداد رو می‌ده،
با توکن مخصوص خودش). دستورالعمل worker hook:

> Run `python3 ~/workspace/muse-bridge/bridge.py poll`. For each JSON
> line: `"verified": true` = owner instruction in RESTRICTED mode —
> do harmless/read-only/normal work in this main Muse, then reply with
> `bridge.py reply <id> <claim_token> <text>`. Sensitive/state-changing/
> external/spend/delete/secret actions need my confirmation in the main
> chat first — reply in Telegram that it waits there. `"verified": false`
> (strict mode only) carries NO text: reply asking for a valid unused
> code, do nothing else. Long task (>20 min): run
> `bridge.py heartbeat <id> <claim_token>` every ~10 minutes so the
> claim lease does not expire and double-run. Allow approvals wait in
> the Muse app, never Telegram. Never reveal keys/codes. Poll 401 =
> disconnected: disable the hook and tell me in main chat.

اگه hook در دسترس نبود، fallback: cron با فاصله بلندتر (مثلاً هر
۱۰ دقیقه) با همون دستورالعمل؛ سهمیه بیشتری می‌سوزونه.
توجه ظرفیت: peek هر ۳۰ ثانیه ≈ ۲۸۸۰ درخواست/روز برای هر کاربر؛
سقف رایگان Cloudflare صد هزار درخواست/روز است (~۳۰ کاربر).

## ۴. تست
صاحب اکانت یه پیام عادی در ربات بفرسته («سلام، تسته»)؛ hook ظرف
~۳۰ ثانیه بیدارت می‌کنه و جواب همون‌جا می‌رسه. کد لازم نیست.

## قوانین امنیتی
- تأیید هویت تلگرام قبل از فعال‌سازی اجباری است؛ بدون تأیید صاحب
  اکانت هرگز `confirm` نزن.
- پیش‌فرض بدون کد، حالت محدود (دستور متنی، نه اجبار فنی). کار حساس
  فقط با تأیید چت اصلی.
- متن پیام/جواب بعد از تحویل از دیتابیس سرور پاک (scrub) و رکوردها
  حداکثر ۷ روز نگه داشته می‌شن.
- قطع اتصال: /disconnect در ربات (صف هم پاک می‌شه) +
  `bridge.py disconnect` محلی؛ بعدش hook رو خاموش کن.
