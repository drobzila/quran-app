const MAX_VIDEO_BYTES = 200 * 1024 * 1024;

function graphUrl(env, path, params = {}) {
  const url = new URL("https://graph.facebook.com/" + env.META_GRAPH_VERSION + "/" + path.replace(/^\//, ""));
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
  }
  return url;
}

async function graphPost(env, path, token, params = {}) {
  const url = graphUrl(env, path, { access_token: token });
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]))
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error?.message || "رفضت Meta طلب النشر.");
  return data;
}

async function uploadBinary(urlValue, token, object, size, mode) {
  const url = new URL(urlValue);
  if (url.protocol !== "https:" || url.hostname !== "rupload.facebook.com") {
    throw new Error("عنوان رفع الفيديو الذي أعادته Meta غير صالح.");
  }
  const headers = {
    authorization: "OAuth " + token,
    offset: "0",
    file_size: String(size),
    "content-type": "application/octet-stream"
  };
  if (mode === "instagram") headers["content-type"] = "application/octet-stream";
  const response = await fetch(url.toString(), {
    method: "POST",
    headers,
    body: object.body
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.success === false) {
    throw new Error(data.error?.message || data.debug_info?.message || "لم تؤكد Meta استلام ملف الفيديو.");
  }
  return data;
}

async function publishInstagram(env, connection, asset, object, caption) {
  if (!connection.instagram?.id) throw new Error("لا يوجد حساب Instagram احترافي مرتبط بهذا التفويض. أعد ربط Instagram وتحقق من مشاركة الحساب.");
  const token = connection.access_token || connection.page_token;
  if (!token) throw new Error("رمز الوصول إلى Instagram غير متاح. أعد ربط الحساب.");
  const container = await graphPost(env, connection.instagram.id + "/media", token, {
    media_type: "REELS",
    upload_type: "resumable",
    caption
  });
  if (!container.id || !container.uri) throw new Error("لم تُرجع Meta بيانات جلسة رفع Instagram المطلوبة.");
  await uploadBinary(container.uri, token, object, asset.size_bytes, "instagram");

  let status = "";
  for (let attempt = 0; attempt < 10; attempt++) {
    const statusUrl = graphUrl(env, container.id, { fields: "status_code", access_token: token });
    const response = await fetch(statusUrl);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error?.message || "تعذر التحقق من معالجة Instagram للفيديو.");
    status = data.status_code || "";
    if (status === "FINISHED") break;
    if (status === "ERROR" || status === "EXPIRED") throw new Error("تعذرت معالجة فيديو Instagram (" + status + ").");
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  if (status !== "FINISHED") throw new Error("ما زال Instagram يعالج الفيديو. لم يتم تأكيد النشر؛ تحقق من حالة العملية قبل إعادة المحاولة.");

  const published = await graphPost(env, connection.instagram.id + "/media_publish", token, { creation_id: container.id });
  if (!published.id) throw new Error("لم تُرجع Instagram معرّف المنشور بعد النشر.");
  let permalink = "";
  try {
    const mediaUrl = graphUrl(env, published.id, { fields: "permalink", access_token: token });
    const mediaResponse = await fetch(mediaUrl);
    const media = await mediaResponse.json().catch(() => ({}));
    if (mediaResponse.ok) permalink = media.permalink || "";
  } catch {}
  return { id: published.id, url: permalink, account: connection.instagram.username || "Instagram" };
}

async function publishFacebook(env, connection, asset, object, caption) {
  if (!connection.page_id || !connection.page_token) throw new Error("لم يتم العثور على صفحة Facebook صالحة. أعد ربط Meta.");
  const token = connection.page_token;
  const started = await graphPost(env, connection.page_id + "/video_reels", token, { upload_phase: "start" });
  if (!started.video_id) throw new Error("لم تُرجع Meta معرّف جلسة رفع Facebook Reels.");
  const uploadUrl = started.upload_url || ("https://rupload.facebook.com/video-upload/" + env.META_GRAPH_VERSION + "/" + started.video_id);
  await uploadBinary(uploadUrl, token, object, asset.size_bytes, "facebook");
  const finished = await graphPost(env, connection.page_id + "/video_reels", token, {
    video_id: started.video_id,
    upload_phase: "finish",
    video_state: "PUBLISHED",
    description: caption
  });
  if (finished.success !== true) throw new Error("لم تؤكد Meta نشر Facebook Reel.");
  let permalink = "https://www.facebook.com/reel/" + started.video_id;
  try {
    const videoUrl = graphUrl(env, started.video_id, { fields: "permalink_url", access_token: token });
    const response = await fetch(videoUrl);
    const data = await response.json().catch(() => ({}));
    if (response.ok && data.permalink_url) permalink = data.permalink_url;
  } catch {}
  return { id: started.video_id, url: permalink, account: connection.page_name || "Facebook" };
}

export async function publishMetaAsset(request, user, env, provider, helpers) {
  const { json, requireEnv, getConnection } = helpers;
  let body;
  try { body = await request.json(); } catch { return json({ error: "بيانات النشر غير صالحة." }, 400); }

  const assetId = String(body.asset_id || "");
  const caption = String(body.caption || "").trim();
  const idempotencyKey = String(body.idempotency_key || "");
  const maxCaption = provider === "instagram" ? 2200 : 5000;
  if (!["instagram", "facebook"].includes(provider)) return json({ error: "منصة غير معروفة." }, 400);
  if (body.consent !== true) return json({ error: "يجب تأكيد موافقتك على النشر في هذه المنصة." }, 400);
  if (!/^[A-Za-z0-9_-]{1,120}$/.test(assetId)) return json({ error: "ملف الفيديو المحدد غير صالح." }, 400);
  if (caption.length > maxCaption) return json({ error: "الوصف أطول من الحد المسموح لهذه المنصة." }, 400);
  if (!/^[a-f0-9-]{36}$/i.test(idempotencyKey)) return json({ error: "معرّف عملية النشر غير صالح." }, 400);
  if (!env.MEDIA_BUCKET || typeof env.MEDIA_BUCKET.get !== "function") return json({ error: "مخزن الفيديوهات غير متاح حالياً." }, 503);

  const previous = await env.DB.prepare(
    "SELECT id,status,external_post_id,external_url FROM publish_jobs WHERE user_id=? AND provider=? AND idempotency_key=?"
  ).bind(user.user_id, provider, idempotencyKey).first();
  const alreadyPublished = await env.DB.prepare(
    "SELECT id,external_post_id,external_url FROM publish_jobs WHERE user_id=? AND asset_id=? AND provider=? AND status='published' ORDER BY published_at DESC LIMIT 1"
  ).bind(user.user_id, assetId, provider).first();
  if (alreadyPublished) return json({ success: true, duplicate: true, status: "published", publish_job_id: alreadyPublished.id, post_id: alreadyPublished.external_post_id, url: alreadyPublished.external_url });
  if (previous?.status === "published") {
    return json({ success: true, duplicate: true, publish_job_id: previous.id, post_id: previous.external_post_id, url: previous.external_url, status: "published" });
  }
  if (previous) return json({ error: "هذه العملية موجودة بالفعل ولم تُحسم نتيجتها. افحص حسابك قبل إنشاء طلب جديد." }, 409);

  const asset = await env.DB.prepare(
    "SELECT id,object_key,filename,content_type,size_bytes FROM media_assets WHERE id=? AND user_id=? AND status='ready' AND kind='video'"
  ).bind(assetId, user.user_id).first();
  if (!asset) return json({ error: "الفيديو غير موجود في مكتبتك أو لا تملك صلاحية الوصول إليه." }, 404);
  if (asset.content_type !== "video/mp4" || !Number.isSafeInteger(Number(asset.size_bytes)) || Number(asset.size_bytes) < 1 || Number(asset.size_bytes) > MAX_VIDEO_BYTES) {
    return json({ error: "يلزم فيديو MP4 جاهز، وألا يتجاوز حجمه 200 ميغابايت." }, 413);
  }

  let jobId = null;
  try {
    requireEnv(env, ["META_GRAPH_VERSION", "TOKEN_ENCRYPTION_KEY"]);
    const connection = provider === "instagram"
      ? ((await getConnection(user.user_id, "instagram", env)) || await getConnection(user.user_id, "meta", env))
      : await getConnection(user.user_id, "meta", env);
    const instagramToken = connection?.access_token || connection?.page_token;
    if (provider === "instagram" && (!connection?.instagram?.id || !instagramToken)) return json({ error: "اربط حساب Instagram الاحترافي أولاً من صفحة الحسابات." }, 401);
    if (provider === "facebook" && !connection?.page_token) return json({ error: "اربط صفحة Facebook أولاً من صفحة الحسابات." }, 401);

    const accountId = provider === "instagram" ? connection.instagram.id : connection.page_id;
    const displayName = provider === "instagram" ? (connection.instagram.username || "Instagram") : (connection.page_name || "Facebook");
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO social_accounts (id,user_id,provider,provider_account_id,display_name,capabilities_json,status,last_verified_at,created_at,updated_at) VALUES (?,?,?,?,?,?, 'connected', ?, ?, ?) ON CONFLICT(user_id,provider,provider_account_id) DO UPDATE SET display_name=excluded.display_name,capabilities_json=excluded.capabilities_json,status='connected',last_verified_at=excluded.last_verified_at,updated_at=excluded.updated_at"
    ).bind(crypto.randomUUID(), user.user_id, provider, accountId, displayName, JSON.stringify({ reels: true, publish: true }), now, now, now).run();
    const socialAccount = await env.DB.prepare(
      "SELECT id FROM social_accounts WHERE user_id=? AND provider=? AND provider_account_id=?"
    ).bind(user.user_id, provider, accountId).first();

    jobId = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO publish_jobs (id,user_id,asset_id,social_account_id,provider,scheduled_at,caption,status,idempotency_key,created_at,updated_at) VALUES (?,?,?,?,?,?,?,'publishing',?,?,?)"
    ).bind(jobId, user.user_id, asset.id, socialAccount?.id || null, provider, now, caption, idempotencyKey, now, now).run();

    const object = await env.MEDIA_BUCKET.get(asset.object_key);
    if (!object) throw new Error("ملف الفيديو غير موجود في مخزن الوسائط.");
    const result = provider === "instagram"
      ? await publishInstagram(env, connection, asset, object, caption)
      : await publishFacebook(env, connection, asset, object, caption);

    const completedAt = Date.now();
    await env.DB.prepare(
      "UPDATE publish_jobs SET status='published',external_post_id=?,external_url=?,published_at=?,updated_at=? WHERE id=? AND user_id=?"
    ).bind(result.id, result.url || null, completedAt, completedAt, jobId, user.user_id).run();
    await env.DB.prepare("DELETE FROM stats_cache WHERE user_id=?").bind(user.user_id).run();
    await env.DB.prepare(
      "INSERT INTO audit_events(id,user_id,event_type,resource_type,resource_id,details_json,created_at) VALUES(?,?,?,?,?,?,?)"
    ).bind(crypto.randomUUID(), user.user_id, provider + ".reel.published", "publish_job", jobId, JSON.stringify({ post_id: result.id, asset_id: asset.id }), completedAt).run();
    return json({ success: true, status: "published", provider, publish_job_id: jobId, post_id: result.id, url: result.url || null, account_name: result.account });
  } catch (error) {
    if (jobId) {
      await env.DB.prepare(
        "UPDATE publish_jobs SET status='failed',error_code=?,error_message=?,updated_at=? WHERE id=? AND user_id=?"
      ).bind(provider + "_publish_failed", String(error?.message || "فشل النشر").slice(0, 300), Date.now(), jobId, user.user_id).run().catch(() => {});
    }
    console.error("Meta publish failed:", { provider, user_id: user.user_id, message: error?.message || "unknown" });
    return json({ error: "تعذر النشر على " + (provider === "instagram" ? "Instagram" : "Facebook") + ": " + String(error?.message || "خطأ غير معروف") }, 502);
  }
}
