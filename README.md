# PixelElectro — الداش بورد (Dashboard + CMS API) على Vercel

يشتغل على **Vercel** (الكود من GitHub) ومعاه خدمتين مجانيتين للتخزين، لأن Vercel مفيهوش قرص دائم:
- **Turso**: قاعدة البيانات (SQLite على السحاب).
- **Vercel Blob**: الصور والفيديوهات المرفوعة (الرفع بيتم من المتصفح مباشرة للتخزين).

## النشر خطوة بخطوة

### 1) GitHub
ارفع محتوى المجلد ده كله (مجلد `pixelelectro-dashboard`) على ريبو جديد (Private).

### 2) قاعدة البيانات (Turso)
1. اعمل حساب على turso.tech وأنشئ قاعدة بيانات (مثلًا `pixelelectro`).
2. من لوحة Turso: خد **Database URL** (بيبدأ بـ `libsql://`) وأنشئ **Token**.

### 3) Vercel
1. Vercel ← Add New ← Project ← اختار الريبو ← Deploy (من غير أي Build Command).
2. من تبويب **Storage** في المشروع: Create ← **Blob** ← اربطه بالمشروع (بيضيف `BLOB_READ_WRITE_TOKEN` تلقائيًا).
3. من **Settings ← Environment Variables** أضف:

| الاسم | القيمة |
|---|---|
| `TURSO_DATABASE_URL` | عنوان قاعدة Turso (`libsql://...`) |
| `TURSO_AUTH_TOKEN` | التوكن |
| `PE_ADMIN_EMAIL` | إيميل المدير الأول |
| `PE_ADMIN_PASSWORD` | باسورد قوي (10 حروف على الأقل) |
| `PE_SITE_ORIGIN` | عنوان الموقع (مثل `https://pixelelectro.com`)، تقدر تحط أكتر من واحد بفاصلة |
| `PE_SITE_URL` | (اختياري) رابط الموقع الرئيسي |
| `CRON_SECRET` | أي نص عشوائي طويل (للنسخ الاحتياطي اليومي التلقائي) |

4. اعمل **Redeploy**، وافتح `https://مشروعك.vercel.app/admin/` وسجّل دخول.
أول طلب بيجهّز الجداول ويحمّل محتوى الموقع الحالي لوحده (ممكن ياخد ثواني).

### 4) ربط الموقع
في مشروع الموقع (`pixelelectro-website`) افتح `config.js` واكتب عنوان الداش:
`window.PE_API = "https://مشروعك.vercel.app";`

## ملاحظات
- الدخول الأول بالإيميل والباسورد من المتغيرات؛ غيّر الباسورد من الداش بعد الدخول.
- النسخ الاحتياطي: لقطة JSON يومية داخل قاعدة البيانات (آخر 14)، وتنزّلها من صفحة Backups.
- ملفات الرفع: صور (حتى 15MB افتراضيًا) وفيديو (حتى 500MB) تتعدل من إعدادات الموقع. حدود خطة Vercel Blob المجانية هي الحاكمة في الحجم الكلي.
- تشغيل محلي للتجربة: `npm install && npm start` (من غير أي متغيرات بيستخدم ملف قاعدة بيانات محلي).
- لو عايز تحمّل المحتوى الأولي من جهازك بدل أول طلب: `TURSO_DATABASE_URL=... TURSO_AUTH_TOKEN=... npm run seed`.
- الاختبارات: `npm test`.

## What's new in this version

- **Website texts** (Dashboard → Website texts): edit every heading/text of the site in English and Arabic. Empty box = default wording.
- **Website settings**: default language, default theme (dark/light) and the three brand colours of the website. Visitors' own choices still win.
- **Overview = statistics**: visits, unique visitors, clicks, project views, top projects, what visitors clicked, language and device split, 7/30/90-day ranges. Anonymous: no IP, no cookies. Collected through `POST /api/public/track`.
- **Site Builder** (Dashboard → Site Builder): design pages on a free canvas: heading/text/image/video/icon/button/shape, section backgrounds (colour, gradient, image, video), safe-margin and ruler guides, grid, snapping, separate mobile layout, undo/redo, preview, draft/publish. A published page lives at `/s/<slug>` on the dashboard domain. Tick "Use as the website home page" and the website package shows it instead of the built-in home.

Redeploy both packages after updating (new tables are created automatically).
