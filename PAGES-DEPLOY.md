# نشر واجهة نسمات على Cloudflare Pages

هذا الإعداد يجعل Pages واجهة الدخول العامة، بينما يبقى Worker `nasamat-quran-stats` مسؤولاً عن الجلسات وD1 وواجهات API وOAuth. لا تُنشر قاعدة البيانات أو الأسرار على Pages.

## إعداد مشروع Pages

أنشئ مشروع Pages جديداً من مستودع `drobzila/quran-app` بالإعدادات التالية:

- Production branch: `main`
- Root directory: `/`
- Build command: اتركه فارغاً
- Build output directory: `public`

ملفات Pages Functions موجودة في `functions/`، وملف `public/_routes.json` يمرر جميع المسارات (بما فيها صفحات HTML) إلى الدالة.

## Service Binding

من إعدادات مشروع Pages:

1. Settings → Functions → Service bindings.
2. أضف binding باسم `OAUTH_WORKER`.
3. اختر Worker الخدمة `nasamat-quran-stats`.
4. اربطه ببيئة Production ثم احفظ وأعد النشر.

لا تستخدم عنوان `workers.dev` في JavaScript أو في المتصفح. الدالة `functions/[[path]].js` تمرر الطلب الأصلي إلى Worker مباشرةً عبر Service Binding، مع الحفاظ على المسار والطريقة والكوكيز وبيانات الطلب.

## عناوين OAuth بعد إنشاء Pages

بعد أن ينشأ مشروع Pages ويظهر نطاقه النهائي، استخدم نفس النطاق في عناوين العودة التالية (استبدل `PAGES_HOST` بالنطاق الفعلي فقط):

- YouTube: `https://PAGES_HOST/oauth/youtube/callback`
- Meta: `https://PAGES_HOST/oauth/meta/callback`

حدّث القيمتين `GOOGLE_REDIRECT_URI` و`META_REDIRECT_URI` في إعدادات Worker `nasamat-quran-stats`، وأضف العنوانين حرفياً إلى Authorized redirect URIs في Google Cloud وValid OAuth Redirect URIs في Meta. اترك بقية أسرار Worker كما هي.

مهم: لا تحذف عناوين العودة القديمة من Google/Meta إلا بعد نجاح اختبار الربط عبر Pages. قيمة redirect URI التي يرسلها Worker يجب أن تطابق العنوان المسجل حرفياً.

## اختبار بعد النشر

1. افتح `https://PAGES_HOST/health` ويجب أن يعيد JSON فيه `ok: true`.
2. افتح `https://PAGES_HOST/` ثم سجّل الدخول إلى حسابك الحالي.
3. تحقق من ظهور إحصائيات YouTube نفسها.
4. اختبر تحديث الإحصائيات وتسجيل الخروج والدخول.
5. اختبر OAuth بعد تحديث redirect URIs.

لا توقف Render ولا تحذف بياناته. لا تنشئ قاعدة D1 جديدة؛ Pages يستخدم Worker الحالي وقاعدة `nasamat-quran` نفسها.
