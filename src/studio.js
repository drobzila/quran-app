const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
});

const STYLES = new Set(["green", "midnight", "royal", "ocean", "sand", "slate", "burgundy", "ivory", "obsidian", "plum"]);
const ASPECT_RATIOS = new Set(["9:16", "1:1", "16:9"]);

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

  return json({ error: "مسار الاستوديو غير موجود." }, 404);
}
