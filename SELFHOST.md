# نصب نسخه شخصی Muse Bridge (ربات و سرور خودت)

مدل دو مرحله‌ایه: مرحله ۱ شروع فوری روی ربات و سرور ماست (بدون
راه‌اندازی)؛ این سند مرحله ۲ است. اگه الان روی سرور عمومی وصلی و
می‌خوای مهاجرت کنی، [MIGRATE.md](MIGRATE.md) رو به Muse خودت بده
تا بدون قطع اتصال فعلی جابه‌جات کنه.

با این روش پیام‌ها از سرور هیچ‌کس جز خودت رد نمی‌شن: ربات تلگرام
خودت + Worker و دیتابیس روی Cloudflare خودت. نصب رو Muse خودت
انجام می‌ده؛ تو فقط دو کار داری.

## قدم‌های تو (کاربر) — فقط همین‌ها

۱. در تلگرام به **@BotFather** پیام بده، `/newbot` بزن و یه ربات
   بساز (اسم و یوزرنیمش رو خودت انتخاب کن).
۲. متن زیر رو کامل کپی کن و برای Muse خودت بفرست.
۳. هر جا Muse ازت خواست: ورود به Cloudflare رو تأیید کن (Allow)،
   توکن رباتت رو فقط در صفحه ورود امن (Secure Vault) وارد کن — هرگز
   در چت نفرست — و وقتی پرسید «این اکانت تلگرام توئه؟» جواب بده.

```text
می‌خوام نسخه شخصی Muse Bridge رو روی Cloudflare خودم نصب کنم تا
پیام‌های تلگرامم از سرور خودم رد بشه. این راهنما رو بخون و همه
مراحلش رو خودت انجام بده، از من فقط تأیید ورود و توکن ربات رو از
مسیر امن بگیر:
https://raw.githubusercontent.com/pvwvuow/muse-bridge/main/SELFHOST.md
```

---

## دستورالعمل نصب — برای Muse کاربر

تو همه کارها رو انجام می‌دی. کاربر هیچ کد و دستوری نمی‌زنه؛ فقط
ربات رو در BotFather ساخته، ورود Cloudflare رو تأیید می‌کنه و توکن
ربات رو از مسیر امن (Secure Vault) می‌ده. توکن رو هرگز در چت
نخواه، چاپ نکن و در فایل ننویس.

### ۱. سورس رو بگیر و بررسی کن
```bash
git clone https://github.com/pvwvuow/muse-bridge ~/workspace/muse-bridge-selfhost
cd ~/workspace/muse-bridge-selfhost
```
سورس عمومیه؛ قبل از deploy خودت مرورش کن (src/index.js کوتاهه).

### ۲. ورود به Cloudflare کاربر
```bash
npx wrangler login
```
لینک ورود رو به کاربر بده تا در مرورگر خودش تأیید کنه. اگه کاربر
اکانت Cloudflare نداره، اول راهنماییش کن رایگان بسازه
(cloudflare.com → Sign up). هیچ رمز Cloudflare از کاربر نگیر.

### ۳. deploy (دیتابیس خودکار ساخته می‌شه)
`wrangler.toml` ریپو برای سلف‌هاست تنظیمه: `database_id` نداره تا
Wrangler دیتابیس D1 رو روی اکانت کاربر خودکار بسازه و بایند کنه.
```bash
npm install
npm run deploy   # = wrangler d1 migrations apply DB --remote && wrangler deploy
```
اگه migrations گفت دیتابیس هنوز نیست، اول یک بار `npx wrangler deploy`
بزن تا D1 ساخته بشه، بعد دوباره `npm run deploy`.
آدرس Worker رو از خروجی بردار: `https://muse-bridge.<subdomain>.workers.dev`
و `GET <worker>/health` رو چک کن (باید ok بده).

### ۴. سکرت‌ها
- `WEBHOOK_SECRET` و `ADMIN_SECRET`: خودت تصادفی بساز و بدون چاپ
  کردن ست کن:
  ```bash
  openssl rand -hex 32 | npx wrangler secret put WEBHOOK_SECRET
  openssl rand -hex 32 | npx wrangler secret put ADMIN_SECRET
  ```
  مقدار WEBHOOK_SECRET رو برای قدم بعد نگه دار (در فایل mode 600
  موقت، بعد از setWebhook پاکش کن)؛ در چت نشونش نده.
- `BOT_TOKEN`: توکن ربات کاربره. از کاربر بخواه از مسیر امن
  (Secure Vault / صفحه ورود امن) واردش کنه و از همون مسیر به
  `wrangler secret put BOT_TOKEN` برسون؛ هرگز در چت، فایل یا
  آرگومان خط فرمان نیاد.

### ۵. وب‌هوک تلگرام
با توکن ربات (از مسیر امن) این رو صدا بزن:
```
POST https://api.telegram.org/bot<TOKEN>/setWebhook
{ "url": "<worker>/tg/webhook",
  "secret_token": "<WEBHOOK_SECRET>",
  "allowed_updates": ["message"] }
```
بعد `getWebhookInfo` رو چک کن که url درسته و خطایی نداره.

### ۶. اتصال Muse کاربر به سرور خودش
به کاربر بگو در ربات خودش `/connect` بزنه و متن آماده‌ای که ربات
می‌ده رو برات بفرسته. اون متن به `/install` روی Worker خودش اشاره
می‌کنه؛ اجراش کن با این تفاوت مهم:
- قبل از pair، آدرس سرور خودش رو ذخیره کن تا bridge.py و hook به
  جای سرور عمومی به سرور خودش وصل بشن:
  ```bash
  mkdir -p ~/.config/muse-bridge
  printf '%s' '<worker-url>' > ~/.config/muse-bridge/base_url
  ```
- pair کن، یوزرنیم تلگرام صاحب کد رو به کاربر نشون بده و فقط با
  تأیید صریحش `bridge.py confirm` بزن (ضد سرقت اتصال).
- hook رو طبق INSTALL.md ثبت کن (peek هر ۳۰ ثانیه؛ Muse فقط وقتی
  پیام هست بیدار می‌شه).

### ۷. تست نهایی
کاربر در ربات خودش یه پیام عادی بفرسته («سلام، تسته»). جواب باید
همون‌جا برسه. `/health` باید `outbound_mode:"direct"` نشون بده
(ارسال مستقیم با توکن خودش؛ رله‌ای در کار نیست).

## نکته‌های صادقانه
- هزینه: پلن رایگان Cloudflare برای یک کاربر کافیه
  (peek سی‌ثانیه‌ای ≈ ۲۸۸۰ درخواست/روز از سقف ۱۰۰ هزار).
- آپدیت: `git pull && npm run deploy` در همون پوشه؛ سکرت‌ها و
  دیتابیس دست نمی‌خورن.
- قطع: `/disconnect` در ربات + حذف Worker از داشبورد Cloudflare.
- حالت پیش‌فرض بدون کد و «محدود» است (دستور متنی، نه اجبار فنی):
  کار عادی مستقیم، کار حساس با تأیید چت اصلی Muse. چون سرور
  مال خود کاربره، بحث «صاحب سرور پیام رو می‌بینه» این‌جا منتفیه.
