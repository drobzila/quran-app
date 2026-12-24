# إعداد محرك الفيديو ومكتبة Nasamat Studio

## ما أُضيف إلى الكود

- واجهة محرك الرندر في مستودع Quran_rendering تدعم طلباً مخصصاً بالسورة ونطاق الآيات والقارئ والنمط والزخرفة.
- Worker الحسابات nasamat-quran-stats ينشئ سجل المهمة في D1، ويتحقق من المستخدم، ثم يرسل المهمة إلى محرك الرندر.
- نتائج الفيديو تحفظ في مخزن R2 الحالي nasamat-tiktok-videos تحت المسار studio/، مع بقاء ملفات TikTok في نطاقها الحالي.
- لا توجد قاعدة بيانات جديدة ولا حاجة إلى ربط Telegram.
- صفحات Studio هي /dashboard/create للإنشاء و/dashboard/library للمكتبة والمعاينة والتنزيل.
- migrations 0003_renderer_jobs.sql و0004_renderer_recovery.sql تضيف مرجع مهمة الرندر ومحاولات الاستعادة إلى جداول Studio الموجودة.

## متطلبات النشر

### 1. محرك Quran_rendering

أنشئ/تحقق من خدمة Render باسم quran-renderer باستخدام render.yaml في مستودع drobzila/Quran_rendering، وتأكد من:

- نجاح بناء Docker وتشغيل Gunicorn.
- أن مسار الصحة / يعيد Quran renderer is running.
- وجود متغير RENDERER_API_KEY في Render. ملف Blueprint يطلب إنشاء قيمة عشوائية تلقائياً.
- نسخ عنوان الخدمة العام (External URL) لاستخدامه في Worker.

لا تضع مفتاح الرندر في Git أو في متصفح المستخدم.

### 2. Worker الحسابات

ملف wrangler.toml يربط MEDIA_BUCKET بالمخزن الموجود nasamat-tiktok-videos. لا تنشئ bucket جديداً ولا تحذف أو تغيّر مخزن TikTok. ملفات Studio تستخدم بادئة مستقلة studio/.

بعد توفر عنوان Render ومفتاحه، من مجلد quran-app نفّذ:

```powershell
npx.cmd wrangler secret put RENDERER_BASE_URL
npx.cmd wrangler secret put RENDERER_API_KEY
```

أدخل عنوان Render عند طلب RENDERER_BASE_URL، وأدخل نفس القيمة الموجودة في Render عند طلب RENDERER_API_KEY. لا ترسل المفتاح في المحادثة.

إذا كانت الخدمة منشورة من GitHub Actions، فإن تغييرات src/ وmigrations/ وwrangler.toml تشغّل Workflow النشر الموجود؛ يطبق migrations المعلقة ثم ينشر Worker.

### 3. Pages

تأكد أن Pages Service Binding باسم STUDIO_API يشير إلى Worker nasamat-quran-stats في بيئة Production، وأن OAUTH_WORKER الحالي لم يتغير.

## اختبار التشغيل

1. افتح Nasamat Studio وسجّل الدخول بحسابك المعتاد.
2. افتح /dashboard/create.
3. اختر سورة قصيرة وآية واحدة، ثم اختر القارئ والنمط.
4. ابدأ الإنشاء وانتظر حتى تصل المهمة إلى ready.
5. افتح /dashboard/library، وتأكد من ظهور الفيديو وتشغيل المعاينة والتنزيل.
6. أعد الاختبار بحساب مستخدم ثانٍ وتأكد من عدم ظهور ملفات الحساب الأول.

## حدود الإصدار الحالي

- الإخراج الحالي عمودي 1080×1920 بنسبة 9:16.
- يسمح الطلب بآية واحدة إلى خمس آيات متتابعة من السورة نفسها.
- حد الخطة المجانية الحالي ثلاث مهام رندر محجوزة يومياً لكل مستخدم.
- حالة المهمة محفوظة في D1 والملف النهائي في R2. عند إعادة تشغيل محرك الرندر يستطيع Studio إعادة إرسال المهمة نفسها بمعرف ثابت حتى محاولتين.
- لا يوجد نشر اجتماعي تلقائي من هذه المرحلة؛ الإنشاء والمعاينة والحفظ فقط.
- يجب أن تنجح أول تجربة فعلية بعد إعداد Render secrets وPages binding قبل إعلان الميزة مفعّلة للمستخدمين.