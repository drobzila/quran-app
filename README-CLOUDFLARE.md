# نشر نسمات على Cloudflare (الخطة المجانية)

هذا المسار يضيف تطبيق Cloudflare Workers + D1 إلى المستودع دون حذف تطبيق Express/SQLite الحالي. يبقى إصدار Render الحالي كما هو إلى أن تنتهي عملية النشر والتحقق ونقل البيانات.

## الخدمات

- Workers لتشغيل API والجلسات وOAuth.
- D1 لتخزين الحسابات والجلسات واتصالات المنصات وذاكرة الإحصائيات.
- Worker Static Assets لاستضافة الواجهة.
- أسرار Worker لحفظ مفاتيح OAuth ومفتاح تشفير رموز الوصول.

## المتطلبات

1. حساب Cloudflare على الخطة المجانية.
2. Node.js حديث وWrangler: `npm install -g wrangler`.
3. مشروع Google Cloud مع YouTube Data API v3 وOAuth Web Client.
4. تطبيق Meta مع Facebook Login وInstagram Graph API والصلاحيات التي توافق عليها Meta.

## الإعداد والنشر

من مجلد المشروع:

```sh
wrangler login
wrangler d1 create nasamat-quran
```

انسخ `database_id` الناتج إلى `wrangler.toml` مكان `REPLACE_WITH_D1_DATABASE_ID`. أنشئ قاعدة البيانات عن بُعد:

```sh
wrangler d1 execute nasamat-quran --remote --file=./migrations/0001_init.sql
wrangler secret put SESSION_SECRET
wrangler secret put TOKEN_ENCRYPTION_KEY
wrangler secret put GOOGLE_CLIENT_ID
wrangler secret put GOOGLE_CLIENT_SECRET
wrangler secret put META_APP_ID
wrangler secret put META_APP_SECRET
wrangler secret put GOOGLE_REDIRECT_URI
wrangler secret put META_REDIRECT_URI
wrangler secret put META_GRAPH_VERSION
```

أنشئ SESSION_SECRET عشوائياً بطول 48 بايت، وTOKEN_ENCRYPTION_KEY من 32 بايت عشوائية ممثلة بـ64 خانة hex بالضبط. يمكن توليدهما باستخدام Node.js عبر crypto.randomBytes. أدخل القيم مباشرة في موجه Wrangler ولا تحفظها في Git أو ترسلها في المحادثة.

انشر Worker أول مرة بعد إعداد D1 والأسرار الأساسية للحصول على نطاق workers.dev، ثم استخدم عنوانه الفعلي كعنوان Redirect:
- `https://YOUR-WORKER.workers.dev/oauth/youtube/callback`
- `https://YOUR-WORKER.workers.dev/oauth/meta/callback`

أضف العنوانين حرفياً إلى إعدادات OAuth في Google وMeta، ثم حدّث قيمتي redirect URI في Worker. يجب ضبط `META_GRAPH_VERSION` على إصدار Graph API المتاح لتطبيق Meta لديك، استخدم إصدار Graph API الفعلي المعتمد في تطبيق Meta لديك.

ثم أضف Redirect URIs في لوحتي Google وMeta، وأدخل العنوانين النهائيين كأسرار Wrangler، ثم انشر مجدداً:

```sh
wrangler secret put GOOGLE_REDIRECT_URI
wrangler secret put META_REDIRECT_URI
wrangler secret put META_GRAPH_VERSION
wrangler deploy
```

افتح `https://YOUR-WORKER.workers.dev`، أنشئ حساباً جديداً ثم افتح لوحة الإحصائيات.

## ملاحظات مهمة قبل التحويل النهائي

- لا يحذف هذا التغيير ملفات Render أو SQLite. قاعدة D1 تبدأ فارغة؛ حسابات Render القديمة لا تنتقل تلقائياً. لا توقف Render ولا تحذف قاعدة بياناته قبل تصديرها وتحويل كلمات المرور/الحسابات بطريقة آمنة.
- يجب إعادة ربط YouTube وMeta من لوحة الإحصائيات بعد النشر؛ لا تنسخ Access Tokens إلى Git.
- أرقام الإحصائيات تظهر فقط بعد موافقة OAuth وصلاحيات API. Meta قد لا يعيد بعض الحقول حسب نوع الحساب والصلاحيات ومراجعة التطبيق.
- يتم تخزين رموز المنصات مشفرة بـ AES-GCM في D1، وتخزين الجلسات كقيم hash.
- تحديث الإحصائيات يقرأ الذاكرة المؤقتة لمدة 15 دقيقة لتقليل استهلاك الحصص.
- الواجهة الحالية `code_artifact.html` صفحة تعريفية فيها بيانات عرض تجريبية، وليست مصدراً لإحصائيات حقيقية. لوحة البيانات الحقيقية الجديدة هي `/dashboard`.
- يجب مراجعة سياسات Google وMeta، وتوفير سياسة خصوصية فعلية قبل فتح الربط لمستخدمين آخرين.
