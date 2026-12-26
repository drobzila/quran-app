const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
});

const STYLES = new Set(["green", "midnight", "royal", "ocean", "sand", "slate", "burgundy", "ivory", "obsidian", "plum"]);
const ASPECT_RATIOS = new Set(["9:16", "1:1", "16:9"]);

const RECITERS = new Set([
  "ar.husary", "ar.abdulbasitmurattal", "ar.minshawi",
  "ar.mahermuaiqly", "ar.alafasy", "ar.muhammadayyoub"
]);
const MOTIFS = new Set([
  "rosette", "eight_point_star", "nested_medallion",
  "diamond_lattice", "flower", "archwork"
]);

function rendererBase(env) {
  const base = String(env.RENDERER_BASE_URL || "").trim().replace(/\/+$/, "");
  if (!base || !env.RENDERER_API_KEY) throw new Error("خدمة الرندر غير مهيأة بعد.");
  return base;
}

async function rendererRequest(env, path, init = {}) {
  const base = rendererBase(env);
  const headers = new Headers(init.headers || {});
  headers.set("X-Renderer-Key", env.RENDERER_API_KEY);
  return fetch(base + path, { ...init, headers });
}

function safeFilename(value) {
  const normalized = String(value || "Quran-video").replaceAll("/", "-").replace(/[\\:*?"<>|\r\n]+/g, "-").trim();
  return (normalized || "Quran-video").slice(0, 90);
}

async function getRenderJob(userId, id, env) {
  return env.DB.prepare(`
    SELECT id, user_id, request_json, status, progress, output_asset_id,
           renderer_job_id, renderer_attempts, error_code, error_message, created_at, started_at,
           completed_at, updated_at
    FROM render_jobs WHERE id=? AND user_id=?
  `).bind(id, userId).first();
}

async function releaseRenderReservation(userId, createdAt, env) {
  const usageDate = new Date(Number(createdAt)).toISOString().slice(0, 10);
  await env.DB.prepare(
    "UPDATE usage_daily SET renders_reserved=MAX(0,renders_reserved-1), updated_at=? WHERE user_id=? AND usage_date=?"
  ).bind(Date.now(), userId, usageDate).run();
}

function publicJob(row) {
  if (!row) return null;
  let request = {};
  try { request = JSON.parse(row.request_json || "{}"); } catch {}
  const progress = Number(row.progress || 0);
  let stage = "starting";
  let message = "تم تسجيل طلبك وتجهيز مهمة إنشاء الفيديو.";
  if (row.status === "queued") { stage = "queued"; message = "طلبك في قائمة الانتظار، وسيبدأ المحرك فور توفر دوره."; }
  else if (row.status === "uploading") { stage = "uploading"; message = "اكتمل إنشاء الفيديو؛ يجري نقله إلى التخزين والتحقق من ظهوره في مكتبتك."; }
  else if (row.status === "ready") { stage = "completed"; message = "تم حفظ الفيديو والتحقق من الملف. أصبح جاهزاً للمعاينة والتنزيل."; }
  else if (row.status === "failed") { stage = "failed"; message = "لم تكتمل المهمة. راجع سبب الخطأ أدناه."; }
  else if (row.error_code === "media_store_pending") { stage = "uploading"; message = row.error_message || "اكتمل الفيديو، لكننا نعيد محاولة حفظه في مكتبتك."; }
  else if (progress < 20) { stage = "preparing_audio"; message = "يجري تحميل التلاوة وتجهيز المقاطع الصوتية للآيات المختارة."; }
  else if (progress < 76) { stage = "rendering_scene"; message = "يجري بناء المشهد القرآني ورسم الخلفية والنص والزخارف."; }
  else if (progress < 95) { stage = "encoding_video"; message = "اكتمل بناء المشهد؛ يجري دمج الصوت وترميز الفيديو بصيغة MP4."; }
  else { stage = "validating_video"; message = "يجري فحص الملف النهائي والتأكد من وجود الصورة والصوت والأبعاد الصحيحة."; }
  return {
    id: row.id,
    status: row.status,
    progress,
    stage,
    message,
    options: request,
    output_asset_id: row.output_asset_id,
    error_code: row.error_code,
    error_message: row.error_message,
    created_at: row.created_at,
    started_at: row.started_at,
    completed_at: row.completed_at
  };
}

async function syncRenderJob(userId, row, env) {
  if (!row || ["ready", "cancelled"].includes(row.status)) return row;
  // A renderer restart can erase its in-memory job while the Studio record remains.
  // Keep renderer_job_missing recoverable so the same job ID can be resubmitted.

  const existingAsset = await env.DB.prepare(
    "SELECT id FROM media_assets WHERE render_job_id=? AND user_id=? AND status='ready'"
  ).bind(row.id, userId).first();
  if (existingAsset) {
    await env.DB.prepare(
      "UPDATE render_jobs SET status='ready', progress=100, output_asset_id=?, completed_at=COALESCE(completed_at,?), updated_at=? WHERE id=? AND user_id=?"
    ).bind(existingAsset.id, Date.now(), Date.now(), row.id, userId).run();
    return getRenderJob(userId, row.id, env);
  }
  if (!row.renderer_job_id) return row;
  if (row.status === "uploading" && Date.now() - Number(row.updated_at || 0) < 120000) return row;

  let response;
  try {
    response = await rendererRequest(env, "/render/" + encodeURIComponent(row.renderer_job_id));
  } catch {
    return row;
  }
  if (response.status === 404) {
    const attempts = Number(row.renderer_attempts || 0);
    if (attempts < 5) {
      let options = {};
      try { options = JSON.parse(row.request_json || "{}"); } catch {}
      try {
        const restart = await rendererRequest(env, "/render", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...options, job_id: row.renderer_job_id })
        });
        const restarted = await restart.json().catch(() => ({}));
        if (restart.ok && restarted.job_id === row.renderer_job_id) {
          await env.DB.prepare(
            "UPDATE render_jobs SET status='rendering', progress=5, renderer_attempts=renderer_attempts+1, error_code=NULL, error_message=NULL, updated_at=? WHERE id=? AND user_id=?"
          ).bind(Date.now(), row.id, userId).run();
          return getRenderJob(userId, row.id, env);
        }
      } catch {}
    }
    await env.DB.prepare(
      "UPDATE render_jobs SET status='failed', error_code='renderer_job_missing', error_message='تعذر استعادة مهمة الرندر بعد عدة محاولات؛ يمكنك المحاولة مجدداً لاحقاً.', completed_at=?, updated_at=? WHERE id=? AND user_id=?"
    ).bind(Date.now(), Date.now(), row.id, userId).run();
    await releaseRenderReservation(userId, row.created_at, env);
    return getRenderJob(userId, row.id, env);
  }
  if (!response.ok) return row;

  const rendererJob = await response.json();
  if (rendererJob.status === "queued" || rendererJob.status === "rendering") {
    const progress = Math.max(Number(row.progress || 5), Math.min(89, Number(rendererJob.progress || 5)));
    await env.DB.prepare(
      "UPDATE render_jobs SET status='rendering', progress=?, updated_at=? WHERE id=? AND user_id=?"
    ).bind(progress, Date.now(), row.id, userId).run();
    return getRenderJob(userId, row.id, env);
  }
  if (rendererJob.status === "failed") {
    await env.DB.prepare(
      "UPDATE render_jobs SET status='failed', error_code='render_failed', error_message=?, completed_at=?, updated_at=? WHERE id=? AND user_id=?"
    ).bind(String(rendererJob.error || "تعذر إنشاء الفيديو.").slice(0, 500), Date.now(), Date.now(), row.id, userId).run();
    await releaseRenderReservation(userId, row.created_at, env);
    return getRenderJob(userId, row.id, env);
  }
  if (rendererJob.status !== "completed") return row;

  const claim = await env.DB.prepare(
    "UPDATE render_jobs SET status='uploading', progress=90, updated_at=? WHERE id=? AND user_id=? AND (status IN ('queued','rendering') OR (status='uploading' AND updated_at<?))"
  ).bind(Date.now(), row.id, userId, Date.now() - 120000).run();
  if (!claim.meta?.changes) return getRenderJob(userId, row.id, env);

  const assetId = "asset_" + row.id;
  const objectKey = "studio/users/" + userId + "/videos/" + assetId + ".mp4";
  try {
    if (!env.MEDIA_BUCKET || typeof env.MEDIA_BUCKET.put !== "function") {
      throw new Error("مخزن الوسائط MEDIA_BUCKET غير مربوط.");
    }
    const download = await rendererRequest(
      env,
      "/render/" + encodeURIComponent(row.renderer_job_id) + "/download"
    );
    if (!download.ok || !download.body) throw new Error("تعذر تنزيل ملف الفيديو من محرك الرندر.");
    const size = Number(rendererJob.size || download.headers.get("content-length") || 0);
    if (!size || size > 200 * 1024 * 1024) throw new Error("حجم الفيديو الناتج غير صالح أو يتجاوز الحد المسموح.");

    const metadata = rendererJob.metadata || {};
    const title = safeFilename(rendererJob.title || metadata.title || "Quran-video");
    await env.MEDIA_BUCKET.put(objectKey, download.body, {
      httpMetadata: { contentType: "video/mp4" },
      customMetadata: { userId: String(userId), renderJobId: row.id }
    });
    await env.DB.prepare(`
      INSERT OR IGNORE INTO media_assets
        (id,user_id,render_job_id,kind,object_key,filename,content_type,size_bytes,
         duration_ms,width,height,checksum,status,created_at)
      VALUES (?,?,?,'video',?,?, 'video/mp4',?,?,?,?,NULL,'ready',?)
    `).bind(
      assetId, userId, row.id, objectKey, title + ".mp4", size,
      Math.round(Number(metadata.duration || 0) * 1000) || null,
      Number(metadata.width || 1080), Number(metadata.height || 1920), Date.now()
    ).run();

    await env.DB.prepare(
      "UPDATE render_jobs SET status='ready', progress=100, output_asset_id=?, error_code=NULL, error_message=NULL, completed_at=?, updated_at=? WHERE id=? AND user_id=?"
    ).bind(assetId, Date.now(), Date.now(), row.id, userId).run();
    const usageDate = new Date(Number(row.created_at)).toISOString().slice(0, 10);
    await env.DB.prepare(
      "UPDATE usage_daily SET renders_completed=renders_completed+1, bytes_stored=bytes_stored+?, updated_at=? WHERE user_id=? AND usage_date=?"
    ).bind(size, Date.now(), userId, usageDate).run();
    await rendererRequest(env, "/render/" + encodeURIComponent(row.renderer_job_id), { method: "DELETE" }).catch(() => {});
  } catch (error) {
    await env.DB.prepare(
      "UPDATE render_jobs SET status='rendering', error_code='media_store_pending', error_message=?, progress=85, updated_at=? WHERE id=? AND user_id=?"
    ).bind(String(error?.message || "تعذر حفظ الفيديو في المكتبة.").slice(0, 500), Date.now(), row.id, userId).run();
  }
  return getRenderJob(userId, row.id, env);
}

async function createRenderJob(request, userId, env) {
  let body;
  try { body = await request.json(); } catch { return json({ error: "بيانات JSON غير صالحة." }, 400); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "بيانات الفيديو غير صالحة." }, 400);
  const surah = Number(body.surah);
  const ayahStart = Number(body.ayah_start);
  const ayahEnd = Number(body.ayah_end);
  const reciter = String(body.reciter || "ar.husary");
  const style = String(body.style || "midnight");
  const motif = String(body.motif || "archwork");
  if (![surah, ayahStart, ayahEnd].every(Number.isInteger) ||
      surah < 1 || surah > 114 || ayahStart < 1 || ayahEnd < ayahStart ||
      ayahEnd - ayahStart > 4) {
    return json({ error: "اختر سورة ونطاقاً صحيحاً من آية واحدة إلى خمس آيات." }, 400);
  }
  if (!RECITERS.has(reciter) || !STYLES.has(style) || !MOTIFS.has(motif)) {
    return json({ error: "القارئ أو النمط أو الزخرفة غير مدعوم." }, 400);
  }
  if (body.aspect_ratio && body.aspect_ratio !== "9:16") {
    return json({ error: "المقاس المتاح حالياً هو العمودي 9:16." }, 400);
  }
  try { rendererBase(env); } catch (error) { return json({ error: error.message }, 503); }
  if (!env.MEDIA_BUCKET || typeof env.MEDIA_BUCKET.put !== "function") {
    return json({ error: "مخزن مكتبة الفيديو غير مربوط بعد؛ يلزم إعداد MEDIA_BUCKET." }, 503);
  }

  const idempotencyKey = String(
    request.headers.get("Idempotency-Key") || body.idempotency_key || crypto.randomUUID()
  ).slice(0, 128);
  const previous = await env.DB.prepare(
    "SELECT id FROM render_jobs WHERE user_id=? AND idempotency_key=?"
  ).bind(userId, idempotencyKey).first();
  if (previous) {
    const existing = await getRenderJob(userId, previous.id, env);
    return json({ job: publicJob(existing), reused: true }, 200);
  }

  const plan = await activePlan(userId, env);
  if (!plan) return json({ error: "تعذر التحقق من حدود الاستخدام المجاني." }, 503);
  const usageDate = new Date().toISOString().slice(0, 10);
  const now = Date.now();
  await env.DB.prepare(
    "INSERT OR IGNORE INTO usage_daily(user_id,usage_date,renders_reserved,renders_completed,publishes_completed,bytes_stored,updated_at) VALUES(?,?,0,0,0,0,?)"
  ).bind(userId, usageDate, now).run();
  const reservation = await env.DB.prepare(
    "UPDATE usage_daily SET renders_reserved=renders_reserved+1, updated_at=? WHERE user_id=? AND usage_date=? AND renders_reserved < ?"
  ).bind(now, userId, usageDate, Number(plan.daily_render_limit || 0)).run();
  if (!reservation.meta?.changes) {
    return json({ error: "بلغت حد إنشاء الفيديوهات اليومي في الخطة المجانية.", limit: plan.daily_render_limit }, 429);
  }

  const id = crypto.randomUUID();
  const options = { surah, ayah_start: ayahStart, ayah_end: ayahEnd, reciter, style, motif, aspect_ratio: "9:16" };
  await env.DB.prepare(`
    INSERT INTO render_jobs
      (id,user_id,content_type,request_json,status,progress,idempotency_key,created_at,updated_at)
    VALUES (?,?,'quran',?,'queued',0,?,?,?)
  `).bind(id, userId, JSON.stringify(options), idempotencyKey, now, now).run();

  try {
    const response = await rendererRequest(env, "/render", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...options, job_id: id })
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || !payload.job_id) {
      throw new Error(payload.error || "تعذر إرسال المهمة إلى محرك الرندر.");
    }
    await env.DB.prepare(
      "UPDATE render_jobs SET renderer_job_id=?, status='rendering', progress=5, started_at=?, updated_at=? WHERE id=? AND user_id=?"
    ).bind(payload.job_id, Date.now(), Date.now(), id, userId).run();
  } catch (error) {
    await env.DB.prepare(
      "UPDATE render_jobs SET status='failed', error_code='renderer_unavailable', error_message=?, completed_at=?, updated_at=? WHERE id=? AND user_id=?"
    ).bind(String(error?.message || "تعذر الاتصال بمحرك الرندر.").slice(0, 500), Date.now(), Date.now(), id, userId).run();
    await releaseRenderReservation(userId, now, env);
  }
  const job = await getRenderJob(userId, id, env);
  return json({ job: publicJob(job) }, job.status === "failed" ? 502 : 202);
}

async function ensureSettings(userId, env) {
  const now = Date.now();
  await env.DB.prepare(`
    INSERT OR IGNORE INTO creator_settings
      (user_id, locale, timezone, default_style, default_aspect_ratio, default_resolution, auto_publish, created_at, updated_at)
    VALUES (?, 'ar', 'Africa/Algiers', 'midnight', '9:16', '1080x1920', 0, ?, ?)
  `).bind(userId, now, now).run();
  return env.DB.prepare(`
    SELECT display_name, locale, timezone, default_reciter, default_style,
           default_aspect_ratio, default_resolution, auto_publish, created_at, updated_at
    FROM creator_settings WHERE user_id=?
  `).bind(userId).first();
}

async function activePlan(userId, env) {
  return env.DB.prepare(`
    SELECT p.id, p.name, p.daily_render_limit, p.connected_account_limit,
           p.storage_limit_bytes, p.monthly_price_minor, p.currency,
           s.status AS subscription_status, s.current_period_end
    FROM plans p
    LEFT JOIN subscriptions s ON s.plan_id=p.id AND s.user_id=?
      AND s.status IN ('active','trialing')
    WHERE p.id=COALESCE(
      (SELECT plan_id FROM subscriptions
       WHERE user_id=? AND status IN ('active','trialing')
       ORDER BY created_at DESC LIMIT 1),
      'free'
    ) AND p.is_active=1
  `).bind(userId, userId).first();
}

export async function handleStudioApi(request, env, user) {
  const url = new URL(request.url);
  const path = url.pathname;
  const userId = user.user_id;

  if (path === "/api/studio/settings" && request.method === "GET") {
    return json({ settings: await ensureSettings(userId, env) });
  }

  if (path === "/api/studio/settings" && request.method === "PUT") {
    let body;
    try { body = await request.json(); } catch { return json({ error: "بيانات JSON غير صالحة." }, 400); }
    const current = await ensureSettings(userId, env);
    const displayName = body.display_name === undefined ? current.display_name : String(body.display_name).trim().slice(0, 60);
    const locale = body.locale === undefined ? current.locale : (["ar", "en", "fr"].includes(body.locale) ? body.locale : null);
    const timezone = body.timezone === undefined ? current.timezone : String(body.timezone).slice(0, 64);
    const reciter = body.default_reciter === undefined ? current.default_reciter : String(body.default_reciter).slice(0, 120);
    const style = body.default_style === undefined ? current.default_style : body.default_style;
    const aspect = body.default_aspect_ratio === undefined ? current.default_aspect_ratio : body.default_aspect_ratio;
    const autoPublish = body.auto_publish === undefined ? current.auto_publish : (body.auto_publish === true ? 1 : body.auto_publish === false ? 0 : -1);
    if (!locale || !STYLES.has(style) || !ASPECT_RATIOS.has(aspect) || autoPublish < 0) {
      return json({ error: "إحدى إعدادات الاستوديو غير صالحة." }, 400);
    }
    if (timezone && !/^[A-Za-z_+-]+(?:\/[A-Za-z0-9_+.-]+)*$/.test(timezone)) {
      return json({ error: "المنطقة الزمنية غير صالحة." }, 400);
    }
    const now = Date.now();
    await env.DB.prepare(`
      UPDATE creator_settings
      SET display_name=?, locale=?, timezone=?, default_reciter=?, default_style=?,
          default_aspect_ratio=?, auto_publish=?, updated_at=?
      WHERE user_id=?
    `).bind(displayName || null, locale, timezone, reciter || null, style, aspect, autoPublish, now, userId).run();
    return json({ settings: await ensureSettings(userId, env) });
  }

  if (path === "/api/studio/plan" && request.method === "GET") {
    const plan = await activePlan(userId, env);
    if (!plan) return json({ error: "لم يتم العثور على خطة نشطة." }, 503);
    return json({ plan });
  }

  if (path === "/api/studio/usage" && request.method === "GET") {
    const usageDate = new Date().toISOString().slice(0, 10);
    const [plan, usage, storage] = await Promise.all([
      activePlan(userId, env),
      env.DB.prepare("SELECT renders_reserved, renders_completed, publishes_completed, bytes_stored FROM usage_daily WHERE user_id=? AND usage_date=?").bind(userId, usageDate).first(),
      env.DB.prepare("SELECT COALESCE(SUM(size_bytes),0) AS bytes_stored FROM media_assets WHERE user_id=? AND status='ready'").bind(userId).first()
    ]);
    if (!plan) return json({ error: "لم يتم العثور على خطة نشطة." }, 503);
    const today = usage || { renders_reserved: 0, renders_completed: 0, publishes_completed: 0 };
    return json({
      date: usageDate,
      plan: { id: plan.id, name: plan.name, daily_render_limit: plan.daily_render_limit, storage_limit_bytes: plan.storage_limit_bytes },
      usage: {
        renders_reserved: today.renders_reserved,
        renders_completed: today.renders_completed,
        publishes_completed: today.publishes_completed,
        storage_bytes: Number(storage?.bytes_stored || 0)
      },
      remaining_renders: plan.daily_render_limit == null ? null : Math.max(0, plan.daily_render_limit - today.renders_reserved)
    });
  }


  if (path === "/api/studio/catalog" && request.method === "GET") {
    try {
      const response = await rendererRequest(env, "/catalog");
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) return json({ error: "تعذر تحميل قائمة خيارات إنشاء الفيديو." }, 502);
      return json(payload);
    } catch (error) {
      return json({ error: error.message || "محرك الرندر غير متاح." }, 503);
    }
  }

  if (path === "/api/studio/estimate" && request.method === "POST") {
    let body;
    try { body = await request.json(); } catch { return json({ error: "بيانات JSON غير صالحة." }, 400); }
    try {
      const response = await rendererRequest(env, "/estimate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          surah: Number(body?.surah),
          ayah_start: Number(body?.ayah_start),
          ayah_end: Number(body?.ayah_end),
          reciter: String(body?.reciter || "ar.husary")
        })
      });
      const payload = await response.json().catch(() => ({}));
      return json(payload, response.status);
    } catch (error) {
      return json({ error: error.message || "تعذر الاتصال بمحرك تقدير المدة." }, 503);
    }
  }

  if (path === "/api/studio/render-jobs" && request.method === "POST") {
    return createRenderJob(request, userId, env);
  }

  if (path === "/api/studio/render-jobs" && request.method === "GET") {
    const rows = await env.DB.prepare(`
      SELECT id, user_id, request_json, status, progress, output_asset_id,
             renderer_job_id, renderer_attempts, error_code, error_message, created_at, started_at,
             completed_at, updated_at
      FROM render_jobs WHERE user_id=? ORDER BY created_at DESC LIMIT 30
    `).bind(userId).all();
    return json({ jobs: (rows.results || []).map(publicJob) });
  }

  const jobPrefix = "/api/studio/render-jobs/";
  const jobId = path.startsWith(jobPrefix) ? path.slice(jobPrefix.length) : "";
  if (jobId && /^[a-f0-9-]+$/i.test(jobId) && request.method === "GET") {
    let job = await getRenderJob(userId, jobId, env);
    if (!job) return json({ error: "المهمة غير موجودة." }, 404);
    job = await syncRenderJob(userId, job, env);
    const asset = job.output_asset_id
      ? await env.DB.prepare("SELECT id,filename,content_type,size_bytes,duration_ms,width,height,created_at FROM media_assets WHERE id=? AND user_id=? AND status='ready'").bind(job.output_asset_id, userId).first()
      : null;
    return json({ job: publicJob(job), asset });
  }

  if (path === "/api/studio/media" && request.method === "GET") {
    const rows = await env.DB.prepare(`
      SELECT id,kind,filename,content_type,size_bytes,duration_ms,width,height,created_at
      FROM media_assets WHERE user_id=? AND status='ready'
      ORDER BY created_at DESC LIMIT 100
    `).bind(userId).all();
    return json({ media: rows.results || [] });
  }

  const mediaPrefix = "/api/studio/media/";
  const mediaSuffix = "/download";
  const mediaId = path.startsWith(mediaPrefix) && path.endsWith(mediaSuffix)
    ? path.slice(mediaPrefix.length, -mediaSuffix.length)
    : "";
  if (mediaId && /^[A-Za-z0-9_-]+$/.test(mediaId) && request.method === "GET") {
    if (!env.MEDIA_BUCKET || typeof env.MEDIA_BUCKET.get !== "function") {
      return json({ error: "مخزن الوسائط غير متاح." }, 503);
    }
    const asset = await env.DB.prepare(
      "SELECT object_key,filename,content_type,size_bytes FROM media_assets WHERE id=? AND user_id=? AND status='ready'"
    ).bind(mediaId, userId).first();
    if (!asset) return json({ error: "الملف غير موجود." }, 404);
    const object = await env.MEDIA_BUCKET.get(asset.object_key);
    if (!object) return json({ error: "ملف الفيديو غير موجود في التخزين." }, 404);
    return new Response(object.body, {
      headers: {
        "Content-Type": asset.content_type || "video/mp4",
        "Content-Length": String(asset.size_bytes || object.size),
        "Content-Disposition": 'inline; filename="' + safeFilename(asset.filename) + '"',
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff"
      }
    });
  }

  return json({ error: "مسار الاستوديو غير موجود." }, 404);
}
