import { handleStudioApi } from "./studio.js";
import { publishMetaAsset } from "./meta-publish.js";
const COOKIE = "nasamat.sid";
const OWNER_COOKIE = "nasamat.owner.sid";
const SESSION_TTL = 60 * 60 * 24 * 14;
const CACHE_TTL = 15 * 60;
const INSTAGRAM_UNIFIED_CONFIG_ID = "1525758289528111";

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const html = (body, status = 200) => new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
const fromB64url = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), c => c.charCodeAt(0));
const randomToken = (n = 32) => b64url(crypto.getRandomValues(new Uint8Array(n)));
const sha = async (s) => b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
const enc = new TextEncoder();

async function hmac(value, secret) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", key, enc.encode(value)));
}
async function passwordHash(password, salt = randomToken(16)) {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  // Cloudflare Workers Web Crypto currently rejects PBKDF2 iteration counts above 100,000.
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt: enc.encode(salt), iterations: 100000, hash: "SHA-256" }, key, 256);
  return { salt, hash: b64url(bits) };
}
async function verifyPassword(password, salt, expected) {
  const actual = (await passwordHash(password, salt)).hash;
  return actual === expected;
}
function cookies(request) {
  return Object.fromEntries((request.headers.get("Cookie") || "").split(";").map(v => v.trim()).filter(Boolean).map(v => {
    const i = v.indexOf("="); return [v.slice(0, i), v.slice(i + 1)];
  }));
}
async function currentOwner(request, env) {
  const raw = cookies(request)[OWNER_COOKIE];
  if (!raw || !env.SESSION_SECRET) return null;
  const [token, signature] = raw.split(".");
  if (!token || !signature || await hmac(token, env.SESSION_SECRET) !== signature) return null;
  return env.DB.prepare("SELECT id,username FROM platform_owner WHERE id=1 AND disabled=0 AND session_token_hash=? AND session_expires_at>?").bind(await sha(token), Date.now()).first();
}
async function setOwnerSession(env) {
  requireEnv(env, ["SESSION_SECRET"]);
  const token = randomToken(), expires = Date.now() + SESSION_TTL * 1000;
  await env.DB.prepare("UPDATE platform_owner SET session_token_hash=?,session_expires_at=? WHERE id=1").bind(await sha(token), expires).run();
  return `${OWNER_COOKIE}=${token}.${await hmac(token, env.SESSION_SECRET)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_TTL}`;
}
function clearOwnerCookie() { return `${OWNER_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`; }
async function accessRequestStatus(userId, env) {
  return env.DB.prepare("SELECT status,created_at,updated_at FROM connection_access_requests WHERE user_id=? ORDER BY created_at DESC LIMIT 1").bind(userId).first();
}
async function ensureAccessRequest(userId, env) {
  const existing = await accessRequestStatus(userId, env);
  if (existing?.status === "pending" || existing?.status === "approved") return existing;
  const now = Date.now();
  await env.DB.prepare("INSERT INTO connection_access_requests(user_id,status,created_at,updated_at) VALUES(?,'pending',?,?) ON CONFLICT(user_id) DO UPDATE SET status='pending',created_at=excluded.created_at,updated_at=excluded.updated_at").bind(userId,now,now).run();
  return accessRequestStatus(userId,env);
}
async function currentUser(request, env) {
  const raw = cookies(request)[COOKIE];
  if (!raw || !env.SESSION_SECRET) return null;
  const [token, signature] = raw.split(".");
  if (!token || !signature || await hmac(token, env.SESSION_SECRET) !== signature) return null;
  const row = await env.DB.prepare("SELECT s.user_id, u.username FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>?").bind(await sha(token), Date.now()).first();
  return row || null;
}
async function setSession(userId, env) {
  requireEnv(env, ["SESSION_SECRET"]);
  const token = randomToken();
  const expires = Date.now() + SESSION_TTL * 1000;
  await env.DB.prepare("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)").bind(await sha(token), userId, expires).run();
  return `${COOKIE}=${token}.${await hmac(token, env.SESSION_SECRET)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_TTL}`;
}
function clearCookie() { return `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`; }

async function handleInstagramWebhook(request, env) {
  if (request.method === "GET") {
    const url = new URL(request.url);
    const mode = url.searchParams.get("hub.mode");
    const token = url.searchParams.get("hub.verify_token");
    const challenge = url.searchParams.get("hub.challenge");
    if (!env.META_WEBHOOK_VERIFY_TOKEN) return new Response("Webhook verification is not configured.", { status: 503 });
    if (mode !== "subscribe" || !challenge || token !== env.META_WEBHOOK_VERIFY_TOKEN) {
      return new Response("Forbidden", { status: 403 });
    }
    return new Response(challenge, { status: 200, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
  }
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, POST" } });
  if (!env.META_APP_SECRET) return json({ error: "Webhook signature verification is not configured." }, 503);
  const rawBody = await request.arrayBuffer();
  if (rawBody.byteLength > 1024 * 1024) return json({ error: "Webhook payload is too large." }, 413);
  const supplied = request.headers.get("x-hub-signature-256") || "";
  if (!/^sha256=[a-f0-9]{64}$/i.test(supplied)) return json({ error: "Invalid webhook signature." }, 401);
  const key = await crypto.subtle.importKey("raw", enc.encode(env.META_APP_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const signature = Uint8Array.from(supplied.slice(7).match(/.{2}/g), byte => parseInt(byte, 16));
  const valid = await crypto.subtle.verify("HMAC", key, signature, rawBody);
  if (!valid) return json({ error: "Invalid webhook signature." }, 401);
  let payload;
  try { payload = JSON.parse(new TextDecoder().decode(rawBody)); } catch { return json({ error: "Invalid JSON payload." }, 400); }
  if (payload?.object !== "instagram" || !Array.isArray(payload.entry)) return json({ error: "Unsupported webhook payload." }, 400);
  const fields = [...new Set(payload.entry.flatMap(entry => (entry.changes || []).map(change => String(change.field || "")).filter(Boolean)))];
  console.log("Instagram webhook received", { entries: payload.entry.length, fields });
  return json({ received: true });
}

function sameOrigin(request) {
  const origin = request.headers.get("Origin");
  return origin === new URL(request.url).origin;
}
async function asset(request, env, path) {
  return env.ASSETS.fetch(new Request(new URL(path, request.url), request));
}
function requireEnv(env, names) {
  const missing = names.filter(n => !env[n]);
  if (missing.length) throw new Error("إعدادات الربط غير مكتملة: " + missing.join(", "));
}
async function encryptObject(value, env) {
  const raw = env.TOKEN_ENCRYPTION_KEY;
  if (!raw || !/^[a-f0-9]{64}$/i.test(raw)) throw new Error("TOKEN_ENCRYPTION_KEY must be 64 hex characters.");
  const keyBytes = Uint8Array.from(raw.match(/.{2}/g), x => parseInt(x, 16));
  const key = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(JSON.stringify(value)));
  return b64url(iv) + "." + b64url(cipher);
}
async function decryptObject(value, env) {
  const [ivText, cipherText] = value.split(".");
  const raw = env.TOKEN_ENCRYPTION_KEY;
  const keyBytes = Uint8Array.from(raw.match(/.{2}/g), x => parseInt(x, 16));
  const key = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["decrypt"]);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64url(ivText) }, key, fromB64url(cipherText));
  return JSON.parse(new TextDecoder().decode(plain));
}
async function saveConnection(userId, provider, payload, env) {
  const encrypted = await encryptObject(payload, env);
  await env.DB.prepare("INSERT INTO connections(user_id,provider,encrypted_payload,updated_at) VALUES(?,?,?,?) ON CONFLICT(user_id,provider) DO UPDATE SET encrypted_payload=excluded.encrypted_payload,updated_at=excluded.updated_at")
    .bind(userId, provider, encrypted, Date.now()).run();
}
async function getConnection(userId, provider, env) {
  const row = await env.DB.prepare("SELECT encrypted_payload FROM connections WHERE user_id=? AND provider=?").bind(userId, provider).first();
  return row ? decryptObject(row.encrypted_payload, env) : null;
}
async function startOAuth(request, env, user, provider) {
  const state = randomToken(32);
  await env.DB.prepare("INSERT INTO oauth_states(state,user_id,provider,expires_at) VALUES(?,?,?,?)").bind(state, user.user_id, provider, Date.now() + 10 * 60 * 1000).run();
  const u = new URL(request.url);
  if (provider === "youtube") {
    requireEnv(env, ["GOOGLE_CLIENT_ID", "GOOGLE_REDIRECT_URI"]);
    const target = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    target.search = new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, redirect_uri: env.GOOGLE_REDIRECT_URI, response_type: "code", scope: "https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/youtube.upload", access_type: "offline", prompt: "consent", state }).toString();
    return Response.redirect(target.toString(), 302);
  }
  requireEnv(env, ["META_APP_ID", "META_REDIRECT_URI", "META_GRAPH_VERSION"]);
  if (provider === "instagram") {
    const target = new URL("https://www.facebook.com/dialog/oauth");
    target.search = new URLSearchParams({
      client_id: env.META_APP_ID,
      config_id: env.META_INSTAGRAM_CONFIG_ID || INSTAGRAM_UNIFIED_CONFIG_ID,
      redirect_uri: env.META_REDIRECT_URI,
      response_type: "code",
      display: "popup",
      prompt: "login",
      state
    }).toString();
    return Response.redirect(target.toString(), 302);
  }
  const target = new URL("https://www.facebook.com/" + env.META_GRAPH_VERSION + "/dialog/oauth");
  target.search = new URLSearchParams({ client_id: env.META_APP_ID, redirect_uri: env.META_REDIRECT_URI, response_type: "code", scope: "pages_show_list,pages_read_engagement,instagram_basic,instagram_content_publish,pages_manage_posts", state }).toString();
  return Response.redirect(target.toString(), 302);
}
async function oauthCallback(request, env, expectedProvider) {
  const u = new URL(request.url), state = u.searchParams.get("state"), code = u.searchParams.get("code");
  if (u.searchParams.get("error")) return html("تم إلغاء تسجيل الدخول أو رفضت Meta الطلب. يمكنك العودة إلى نسمات والمحاولة مجدداً.", 400);
  if (!state || !code) return html("فشل التحقق من موافقة المنصة. أعد المحاولة من لوحة الإحصائيات.", 400);
  const row = await env.DB.prepare("SELECT user_id,provider FROM oauth_states WHERE state=? AND expires_at>?").bind(state, Date.now()).first();
  if (!row || !["youtube", "meta", "instagram"].includes(row.provider) || (expectedProvider === "auto" ? !["meta", "instagram"].includes(row.provider) : row.provider !== expectedProvider)) return html("انتهت صلاحية عملية الربط أو أن مسار العودة غير مطابق. ارجع إلى نسمات وأعد المحاولة.", 400);
  const provider = row.provider;
  const signedIn = await currentUser(request, env);
  if (provider === "meta" || provider === "instagram") { const access=await accessRequestStatus(row.user_id,env); if (!access || access.status==="rejected") return html("طلب الربط غير متاح حالياً. ارجع إلى نسمات وابدأ طلباً جديداً.",403); }
  if (!signedIn || signedIn.user_id !== row.user_id) return html("جلسة الدخول لا تطابق الحساب الذي بدأ الربط. سجّل الدخول إلى الحساب الصحيح ثم أعد المحاولة.", 403);
  await env.DB.prepare("DELETE FROM oauth_states WHERE state=?").bind(state).run();
  if (provider === "youtube") {
    requireEnv(env, ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_REDIRECT_URI"]);
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, redirect_uri: env.GOOGLE_REDIRECT_URI, grant_type: "authorization_code" }) });
    const token = await tokenRes.json();
    if (!tokenRes.ok) throw new Error("تعذر إكمال ربط YouTube: " + (token.error_description || token.error || "OAuth error"));
    const previous = await getConnection(row.user_id, provider, env);
    await saveConnection(row.user_id, provider, { access_token: token.access_token, refresh_token: token.refresh_token || previous?.refresh_token, expires_at: Date.now() + (token.expires_in || 3600) * 1000 }, env);
  } else if (provider === "instagram") {
    requireEnv(env, ["META_APP_ID", "META_APP_SECRET", "META_GRAPH_VERSION", "TOKEN_ENCRYPTION_KEY"]);
    const tokenUrl = new URL("https://graph.facebook.com/" + env.META_GRAPH_VERSION + "/oauth/access_token");
    tokenUrl.search = new URLSearchParams({ client_id: env.META_APP_ID, client_secret: env.META_APP_SECRET, code }).toString();
    const tokenRes = await fetch(tokenUrl);
    const token = await tokenRes.json();
    if (!tokenRes.ok || !token.access_token) throw new Error("تعذر إكمال Unified Login: " + (token.error?.message || "OAuth error"));
    const meUrl = new URL("https://graph.facebook.com/" + env.META_GRAPH_VERSION + "/me");
    meUrl.search = new URLSearchParams({ fields: "client_business_id", access_token: token.access_token }).toString();
    const meRes = await fetch(meUrl), me = await meRes.json();
    if (!meRes.ok || !me.client_business_id) throw new Error("لم تتمكن Meta من تحديد ملف النشاط التجاري الذي فوّض الحساب.");
    const accountsUrl = new URL("https://graph.facebook.com/" + env.META_GRAPH_VERSION + "/me/assigned_instagram_accounts");
    accountsUrl.search = new URLSearchParams({ fields: "id,username", access_token: token.access_token }).toString();
    const accountsRes = await fetch(accountsUrl), accountsData = await accountsRes.json();
    if (!accountsRes.ok) throw new Error("تعذر جلب حسابات Instagram المفوضة: " + (accountsData.error?.message || "API error"));
    const accounts = (accountsData.data || []).filter(account => account.id).map(account => ({ id: String(account.id), username: account.username || null }));
    if (!accounts.length) throw new Error("لم تشارك أي حساب Instagram احترافي مع نسمات. تحقق من اختيار الحساب داخل نافذة Meta.");
    const instagramPayload = {
      token_type: "business_integration_system_user",
      access_token: token.access_token,
      expires_in: token.expires_in ?? null,
      expires_at: token.expires_in ? Date.now() + Number(token.expires_in) * 1000 : null,
      client_business_id: String(me.client_business_id),
      config_id: env.META_INSTAGRAM_CONFIG_ID || INSTAGRAM_UNIFIED_CONFIG_ID,
      instagram_accounts: accounts,
      instagram: accounts[0]
    };
    const access = await accessRequestStatus(row.user_id, env);
    if (access?.status === "approved") {
      await saveConnection(row.user_id, "instagram", instagramPayload, env);
    } else if (access?.status === "pending") {
      const encrypted = await encryptObject(instagramPayload, env);
      await env.DB.prepare("INSERT INTO pending_instagram_connections(user_id,encrypted_payload,created_at) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET encrypted_payload=excluded.encrypted_payload,created_at=excluded.created_at")
        .bind(row.user_id, encrypted, Date.now()).run();
    } else {
      return html("لم يعد طلب الربط متاحاً. ارجع إلى نسمات وابدأ طلباً جديداً.", 403);
    }
  } else {
    requireEnv(env, ["META_APP_ID", "META_APP_SECRET", "META_REDIRECT_URI", "META_GRAPH_VERSION"]);
    const tokenUrl = new URL("https://graph.facebook.com/" + env.META_GRAPH_VERSION + "/oauth/access_token");
    tokenUrl.search = new URLSearchParams({ client_id: env.META_APP_ID, client_secret: env.META_APP_SECRET, redirect_uri: env.META_REDIRECT_URI, code }).toString();
    const tokenRes = await fetch(tokenUrl);
    const token = await tokenRes.json();
    if (!tokenRes.ok || !token.access_token) throw new Error("تعذر إكمال ربط Meta: " + (token.error?.message || "OAuth error"));
    const longUrl = new URL("https://graph.facebook.com/" + env.META_GRAPH_VERSION + "/oauth/access_token");
    longUrl.search = new URLSearchParams({ grant_type: "fb_exchange_token", client_id: env.META_APP_ID, client_secret: env.META_APP_SECRET, fb_exchange_token: token.access_token }).toString();
    const longRes = await fetch(longUrl), longToken = await longRes.json();
    const userToken = longRes.ok && longToken.access_token ? longToken.access_token : token.access_token;
    const pagesUrl = new URL("https://graph.facebook.com/" + env.META_GRAPH_VERSION + "/me/accounts");
    pagesUrl.search = new URLSearchParams({ fields: "id,name,access_token,fan_count,instagram_business_account{id,username,followers_count,media_count}", access_token: userToken }).toString();
    const pagesRes = await fetch(pagesUrl), pages = await pagesRes.json();
    if (!pagesRes.ok) throw new Error("تعذر قراءة صفحات Meta: " + (pages.error?.message || "API error"));
    const availablePages = (pages.data || []).filter(p => p.id && p.access_token).map(p => ({
      page_id: String(p.id),
      page_name: String(p.name || "Facebook Page"),
      page_token: p.access_token,
      page_followers: p.fan_count ?? null,
      instagram: p.instagram_business_account || null
    }));
    if (!availablePages.length) throw new Error("لم يتم العثور على صفحات Facebook يمكنك إدارتها. تحقق من صلاحيات الصفحات في حسابك.");
    const page = availablePages.find(p => p.instagram?.id) || availablePages[0];
    const metaPayload = {
      pages: availablePages,
      page_id: page.page_id,
      page_name: page.page_name,
      page_token: page.page_token,
      page_followers: page.page_followers,
      instagram: page.instagram
    };
    const access = await accessRequestStatus(row.user_id, env);
    if (access?.status === "approved") {
      await saveConnection(row.user_id, provider, metaPayload, env);
    } else if (access?.status === "pending") {
      const encrypted = await encryptObject(metaPayload, env);
      await env.DB.prepare("INSERT INTO pending_meta_connections(user_id,encrypted_payload,created_at) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET encrypted_payload=excluded.encrypted_payload,created_at=excluded.created_at")
        .bind(row.user_id, encrypted, Date.now()).run();
    } else {
      return html("لم يعد طلب الربط متاحاً. ارجع إلى نسمات وابدأ طلباً جديداً.", 403);
    }
  }
  const approved = (await accessRequestStatus(row.user_id, env))?.status === "approved";
  const destination = provider === "youtube"
    ? "/dashboard/youtube?connected=1"
    : provider === "instagram"
      ? (approved ? "/dashboard?connected=instagram" : "/dashboard?connected=instagram-pending")
      : (approved ? "/dashboard?connected=meta" : "/dashboard?connected=meta-pending");
  return Response.redirect(new URL(destination, request.url).toString(), 302);
}
async function googleToken(connection, env) {
  if (connection.expires_at > Date.now() + 120000) return connection;
  if (!connection.refresh_token) throw new Error("انتهت صلاحية YouTube. أعد ربط القناة.");
  const response = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, refresh_token: connection.refresh_token, grant_type: "refresh_token" }) });
  const data = await response.json();
  if (!response.ok) throw new Error("تعذر تحديث صلاحية YouTube.");
  const next = { ...connection, access_token: data.access_token, expires_at: Date.now() + (data.expires_in || 3600) * 1000 };
  return next;
}

async function publishYouTubeAsset(request, user, env) {
  let body;
  try { body = await request.json(); } catch { return json({ error: "بيانات النشر غير صالحة." }, 400); }

  const assetId = String(body.asset_id || "");
  const title = String(body.title || "").trim();
  const description = String(body.description || "").trim();
  const privacy = String(body.privacy_status || "private");
  const idempotencyKey = String(body.idempotency_key || "");

  if (body.consent !== true) return json({ error: "يجب تأكيد موافقتك على نشر هذا الفيديو." }, 400);
  if (!/^[A-Za-z0-9_-]{1,120}$/.test(assetId)) return json({ error: "ملف الفيديو المحدد غير صالح." }, 400);
  if (!title || title.length > 100) return json({ error: "عنوان الفيديو مطلوب، وبحد أقصى 100 حرف." }, 400);
  if (description.length > 5000) return json({ error: "الوصف يتجاوز الحد المسموح به وهو 5000 حرف." }, 400);
  if (!["private", "unlisted", "public"].includes(privacy)) return json({ error: "مستوى الخصوصية غير صالح." }, 400);
  if (!/^[a-f0-9-]{36}$/i.test(idempotencyKey)) return json({ error: "معرّف عملية النشر غير صالح." }, 400);

  const previous = await env.DB.prepare(
    "SELECT id,status,external_post_id,external_url FROM publish_jobs WHERE user_id=? AND provider='youtube' AND idempotency_key=?"
  ).bind(user.user_id, idempotencyKey).first();
  if (previous?.status === "published") {
    return json({ success: true, duplicate: true, publish_job_id: previous.id, video_id: previous.external_post_id, url: previous.external_url, status: "published" });
  }
  if (previous) return json({ error: "هذه العملية قيد المعالجة أو انتهت بالفشل. لا تعِد إرسالها؛ ابدأ طلباً جديداً بعد التحقق من قناتك." }, 409);

  const asset = await env.DB.prepare(
    "SELECT id,object_key,filename,content_type,size_bytes FROM media_assets WHERE id=? AND user_id=? AND status='ready' AND kind='video'"
  ).bind(assetId, user.user_id).first();
  if (!asset) return json({ error: "الفيديو غير موجود في مكتبتك أو لا تملك صلاحية الوصول إليه." }, 404);
  if (!asset.content_type?.toLowerCase().startsWith("video/") || !Number.isSafeInteger(Number(asset.size_bytes)) || Number(asset.size_bytes) < 1 || Number(asset.size_bytes) > 200 * 1024 * 1024) {
    return json({ error: "نوع الفيديو أو حجمه غير مدعوم. الحد الأقصى 200 ميغابايت." }, 413);
  }
  if (!env.MEDIA_BUCKET || typeof env.MEDIA_BUCKET.get !== "function") {
    return json({ error: "مخزن الفيديوهات غير متاح حالياً." }, 503);
  }

  let connection;
  let jobId = null;
  try {
    requireEnv(env, ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "TOKEN_ENCRYPTION_KEY"]);
    connection = await getConnection(user.user_id, "youtube", env);
    if (!connection) return json({ error: "اربط قناة YouTube أولاً من صفحة الحسابات." }, 401);
    const fresh = await googleToken(connection, env);
    if (fresh !== connection) {
      await saveConnection(user.user_id, "youtube", fresh, env);
      connection = fresh;
    }

    const channelResponse = await fetch("https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true", {
      headers: { authorization: "Bearer " + connection.access_token }
    });
    const channelPayload = await channelResponse.json();
    if (!channelResponse.ok) throw new Error(channelPayload.error?.message || "تعذر التحقق من قناة YouTube.");
    const channel = channelPayload.items?.[0];
    if (!channel?.id) throw new Error("لم يتم العثور على قناة YouTube في الحساب المرتبط.");

    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO social_accounts (id,user_id,provider,provider_account_id,display_name,capabilities_json,status,last_verified_at,created_at,updated_at) VALUES (?,?, 'youtube', ?, ?, ?, 'connected', ?, ?, ?) ON CONFLICT(user_id,provider,provider_account_id) DO UPDATE SET display_name=excluded.display_name,capabilities_json=excluded.capabilities_json,status='connected',last_verified_at=excluded.last_verified_at,updated_at=excluded.updated_at"
    ).bind(crypto.randomUUID(), user.user_id, channel.id, channel.snippet?.title || "YouTube", JSON.stringify({ upload: true }), now, now, now).run();

    const socialAccount = await env.DB.prepare(
      "SELECT id FROM social_accounts WHERE user_id=? AND provider='youtube' AND provider_account_id=?"
    ).bind(user.user_id, channel.id).first();

    jobId = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO publish_jobs (id,user_id,asset_id,social_account_id,provider,scheduled_at,caption,title,privacy_level,status,idempotency_key,created_at,updated_at) VALUES (?,?,?,?, 'youtube', ?, ?, ?, ?, 'publishing', ?, ?, ?)"
    ).bind(jobId, user.user_id, asset.id, socialAccount?.id || null, now, description, title, privacy, idempotencyKey, now, now).run();

    const object = await env.MEDIA_BUCKET.get(asset.object_key);
    if (!object) throw new Error("ملف الفيديو غير موجود في مخزن الوسائط.");

    const startResponse = await fetch("https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status", {
      method: "POST",
      headers: {
        authorization: "Bearer " + connection.access_token,
        "content-type": "application/json; charset=UTF-8",
        "x-upload-content-type": asset.content_type || "video/mp4",
        "x-upload-content-length": String(asset.size_bytes)
      },
      body: JSON.stringify({
        snippet: { title, description, categoryId: "27" },
        status: { privacyStatus: privacy }
      })
    });
    if (!startResponse.ok || !startResponse.headers.get("location")) {
      const errorPayload = await startResponse.json().catch(() => ({}));
      throw new Error(errorPayload.error?.message || "رفض YouTube بدء رفع الفيديو.");
    }

    const uploadResponse = await fetch(startResponse.headers.get("location"), {
      method: "PUT",
      headers: {
        "content-type": asset.content_type || "video/mp4",
        "content-length": String(object.size || asset.size_bytes)
      },
      body: object.body
    });
    const uploaded = await uploadResponse.json().catch(() => ({}));
    if (!uploadResponse.ok || !uploaded.id) {
      throw new Error(uploaded.error?.message || "لم يؤكد YouTube اكتمال رفع الفيديو.");
    }

    const videoUrl = "https://www.youtube.com/watch?v=" + uploaded.id;
    await env.DB.prepare(
      "UPDATE publish_jobs SET status='published',external_post_id=?,external_url=?,published_at=?,updated_at=? WHERE id=? AND user_id=?"
    ).bind(uploaded.id, videoUrl, Date.now(), Date.now(), jobId, user.user_id).run();
    const usageDate = new Date().toISOString().slice(0, 10);
    await env.DB.prepare(
      "INSERT INTO usage_daily(user_id,usage_date,publishes_completed,updated_at) VALUES(?,?,1,?) ON CONFLICT(user_id,usage_date) DO UPDATE SET publishes_completed=publishes_completed+1,updated_at=excluded.updated_at"
    ).bind(user.user_id, usageDate, Date.now()).run();
    await env.DB.prepare("DELETE FROM stats_cache WHERE user_id=?").bind(user.user_id).run();
    await env.DB.prepare(
      "INSERT INTO audit_events(id,user_id,event_type,resource_type,resource_id,details_json,created_at) VALUES(?,?, 'youtube.video.published', 'publish_job', ?, ?, ?)"
    ).bind(crypto.randomUUID(), user.user_id, jobId, JSON.stringify({ video_id: uploaded.id, asset_id: asset.id, privacy_status: privacy }), Date.now()).run();

    return json({ success: true, status: "published", publish_job_id: jobId, video_id: uploaded.id, url: videoUrl, channel_name: channel.snippet?.title || "YouTube" });
  } catch (error) {
    if (jobId) {
      await env.DB.prepare(
        "UPDATE publish_jobs SET status='failed',error_code='youtube_publish_failed',error_message=?,updated_at=? WHERE id=? AND user_id=?"
      ).bind(String(error?.message || "فشل النشر").slice(0, 300), Date.now(), jobId, user.user_id).run().catch(() => {});
    }
    console.error("YouTube publish failed:", { user_id: user.user_id, message: error?.message || "unknown" });
    return json({ error: "تعذر نشر الفيديو على YouTube: " + String(error?.message || "خطأ غير معروف").slice(0, 240) }, 502);
  }
}

async function fetchStats(userId, env, force = false) {
  const cached = await env.DB.prepare("SELECT payload,updated_at FROM stats_cache WHERE user_id=?").bind(userId).first();
  if (!force && cached && Date.now() - cached.updated_at < CACHE_TTL) return { ...JSON.parse(cached.payload), cached: true, updatedAt: cached.updated_at };
  const result = { youtube: { connected: false }, instagram: { connected: false }, facebook: { connected: false }, updatedAt: Date.now(), cached: false };
  const yt = await getConnection(userId, "youtube", env);
  if (yt) {
    const fresh = await googleToken(yt, env);
    if (fresh !== yt) await saveConnection(userId, "youtube", fresh, env);
    const response = await fetch("https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&mine=true", { headers: { authorization: "Bearer " + fresh.access_token } });
    const data = await response.json();
    if (!response.ok) throw new Error("تعذر جلب إحصائيات YouTube: " + (data.error?.message || "API error"));
    const channel = data.items?.[0];
    result.youtube = channel ? { connected: true, name: channel.snippet?.title, image: channel.snippet?.thumbnails?.default?.url, subscribers: channel.statistics?.hiddenSubscriberCount ? null : Number(channel.statistics?.subscriberCount || 0), views: Number(channel.statistics?.viewCount || 0), videos: Number(channel.statistics?.videoCount || 0) } : { connected: true, error: "لم يتم العثور على قناة في حساب Google هذا." };
  }
  const meta = await getConnection(userId, "meta", env);
  if (meta) {
    const v = env.META_GRAPH_VERSION;
    const pageUrl = new URL("https://graph.facebook.com/" + v + "/" + meta.page_id);
    pageUrl.search = new URLSearchParams({ fields: "id,name,fan_count", access_token: meta.page_token }).toString();
    const pageRes = await fetch(pageUrl), page = await pageRes.json();
    if (!pageRes.ok) throw new Error("تعذر جلب إحصائيات Facebook: " + (page.error?.message || "API error"));
    result.facebook = { connected: true, name: page.name || meta.page_name, followers: Number(page.fan_count ?? meta.page_followers ?? 0) };
    if (meta.instagram?.id) {
      const igUrl = new URL("https://graph.facebook.com/" + v + "/" + meta.instagram.id);
      igUrl.search = new URLSearchParams({ fields: "id,username,followers_count,media_count,profile_picture_url", access_token: meta.page_token }).toString();
      const igRes = await fetch(igUrl), ig = await igRes.json();
      if (!igRes.ok) throw new Error("تعذر جلب إحصائيات Instagram: " + (ig.error?.message || "API error"));
      result.instagram = { connected: true, name: ig.username || meta.instagram.username, image: ig.profile_picture_url, followers: Number(ig.followers_count || 0), posts: Number(ig.media_count || 0) };
    }
  }
  const instagramConnection = await getConnection(userId, "instagram", env);
  if (instagramConnection?.access_token && instagramConnection.instagram?.id) {
    const igUrl = new URL("https://graph.facebook.com/" + env.META_GRAPH_VERSION + "/" + instagramConnection.instagram.id);
    igUrl.search = new URLSearchParams({ fields: "id,username,followers_count,media_count,profile_picture_url", access_token: instagramConnection.access_token }).toString();
    const igRes = await fetch(igUrl), ig = await igRes.json();
    if (!igRes.ok) throw new Error("تعذر جلب إحصائيات Instagram: " + (ig.error?.message || "API error"));
    result.instagram = { connected: true, name: ig.username || instagramConnection.instagram.username, image: ig.profile_picture_url, followers: Number(ig.followers_count || 0), posts: Number(ig.media_count || 0) };
  }
  await env.DB.prepare("INSERT INTO stats_cache(user_id,payload,updated_at) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at").bind(userId, JSON.stringify(result), result.updatedAt).run();
  return result;
}
export default {
  async fetch(request, env) {
    try {
      if (!env.DB || !env.ASSETS) return new Response("Cloudflare bindings DB/ASSETS are required.", { status: 500 });
      const url = new URL(request.url), path = url.pathname;
      if (path !== "/webhooks/instagram" && request.method !== "GET" && !sameOrigin(request)) return json({ error: "طلب غير مسموح." }, 403);
      if (path === "/health") return json({ ok: true, service: "nasamat-cloudflare" });
      if (path === "/webhooks/instagram") return handleInstagramWebhook(request, env);
      if (path === "/") return asset(request, env, "/");
      if (path === "/login" && request.method === "GET") return asset(request, env, "/login");
      if (path === "/register" && request.method === "GET") return asset(request, env, "/register");
      if (path === "/privacy" && request.method === "GET") return asset(request, env, "/privacy");
      if (path === "/data-deletion" && request.method === "GET") return asset(request, env, "/data-deletion");
      if (path === "/quran") {
        if (!await currentUser(request, env)) return Response.redirect(new URL("/login", request.url), 302);
        return asset(request, env, "/quran");
      }
      if (path === "/dashboard") {
        if (!await currentUser(request, env)) return Response.redirect(new URL("/login", request.url), 302);
        return asset(request, env, "/dashboard");
      }
      if (path === "/register" && request.method === "POST") {
        const form = await request.formData(), username = String(form.get("username") || "").trim(), password = String(form.get("password") || "");
        if (!/^[\p{L}\p{N}_.-]{3,30}$/u.test(username) || password.length < 10 || new TextEncoder().encode(password).length > 128) return Response.redirect(new URL("/register?error=invalid", request.url), 303);
        const pass = await passwordHash(password);
        try {
          const created = await env.DB.prepare("INSERT INTO users(username,password_hash,password_salt,created_at) VALUES(?,?,?,?)").bind(username, pass.hash, pass.salt, Date.now()).run();
          return new Response(null, { status: 303, headers: { location: "/dashboard", "set-cookie": await setSession(created.meta.last_row_id, env) } });
        } catch { return Response.redirect(new URL("/register?error=exists", request.url), 303); }
      }
      if (path === "/login" && request.method === "POST") {
        const form = await request.formData(), username = String(form.get("username") || "").trim(), password = String(form.get("password") || "");
        // One sign-in form for everyone: the platform owner is recognized first.
        const owner = await env.DB.prepare("SELECT username,password_hash,password_salt,disabled FROM platform_owner WHERE id=1").first();
        if (owner && !owner.disabled && username === owner.username && await verifyPassword(password, owner.password_salt, owner.password_hash)) {
          return new Response(null, { status: 303, headers: { location: "/owner", "set-cookie": await setOwnerSession(env) } });
        }
        const user = await env.DB.prepare("SELECT id,username,password_hash,password_salt FROM users WHERE username=?").bind(username).first();
        if (!user || !(await verifyPassword(password, user.password_salt, user.password_hash))) return Response.redirect(new URL("/login?error=1", request.url), 303);
        return new Response(null, { status: 303, headers: { location: "/dashboard", "set-cookie": await setSession(user.id, env) } });
      }
      if (path === "/api/owner/setup" && request.method === "POST") {
        let body; try { body = await request.json(); } catch { return json({error:"بيانات الإعداد غير صالحة."},400); }
        if (!env.OWNER_SETUP_SECRET || String(body.setup_key || "") !== env.OWNER_SETUP_SECRET) return json({error:"مفتاح التهيئة غير صحيح أو غير مضبوط في إعدادات الخادم."},403);
        if (String(body.username || "") !== "nasamat_owner") return json({error:"اسم المسؤول المعتمد هو nasamat_owner."},400);
        const password=String(body.password||"");
        if (password.length<12 || new TextEncoder().encode(password).length>128) return json({error:"اختر كلمة مرور من 12 حرفاً على الأقل وبحد أقصى 128 بايت."},400);
        const existing=await env.DB.prepare("SELECT id FROM platform_owner WHERE id=1").first();
        if (existing) return json({error:"تم إعداد حساب المسؤول مسبقاً. استخدم صفحة تسجيل الدخول."},409);
        const pass=await passwordHash(password);
        await env.DB.prepare("INSERT INTO platform_owner(id,username,password_hash,password_salt,created_at,disabled) VALUES(1,'nasamat_owner',?,?,?,0)").bind(pass.hash,pass.salt,Date.now()).run();
        return json({ok:true,redirect:"/owner/login"});
      }
      if (path === "/api/owner/login" && request.method === "POST") {
        let body; try { body=await request.json(); } catch { return json({error:"بيانات الدخول غير صالحة."},400); }
        const owner=await env.DB.prepare("SELECT username,password_hash,password_salt,disabled FROM platform_owner WHERE id=1").first();
        if (!owner || owner.disabled || body.username!=="nasamat_owner" || !(await verifyPassword(String(body.password||""),owner.password_salt,owner.password_hash))) return json({error:"اسم المستخدم أو كلمة المرور غير صحيحين."},401);
        return new Response(JSON.stringify({ok:true}),{headers:{"content-type":"application/json","cache-control":"no-store","set-cookie":await setOwnerSession(env)}});
      }
      if (path === "/api/owner/logout" && request.method === "POST") return new Response(JSON.stringify({ok:true}),{headers:{"content-type":"application/json","set-cookie":clearOwnerCookie(),"cache-control":"no-store"}});
      if (path.startsWith("/api/owner/")) {
        const owner=await currentOwner(request,env);
        if (!owner) return json({error:"يلزم تسجيل دخول المسؤول."},401);
        if (path === "/api/owner/me" && request.method === "GET") return json({username:owner.username});
        if (path === "/api/owner/requests" && request.method === "GET") {
          const rows=await env.DB.prepare("SELECT r.user_id,r.status,r.created_at,r.updated_at,u.username,p.encrypted_payload,ip.encrypted_payload AS instagram_payload FROM connection_access_requests r JOIN users u ON u.id=r.user_id LEFT JOIN pending_meta_connections p ON p.user_id=r.user_id LEFT JOIN pending_instagram_connections ip ON ip.user_id=r.user_id ORDER BY CASE r.status WHEN 'pending' THEN 0 ELSE 1 END,r.created_at DESC LIMIT 200").all();
          const requests=[];
          for (const row of rows.results||[]) {
            let meta=null;
            if (row.encrypted_payload) {
              try {
                const payload=await decryptObject(row.encrypted_payload,env);
                meta={pages:(payload.pages||[]).map(page=>({id:String(page.page_id||""),name:page.page_name||"Facebook Page",instagram:page.instagram?{id:String(page.instagram.id||""),username:page.instagram.username||null}:null}))};
              } catch { meta={error:"تعذر قراءة بيانات الحساب المشفّرة."}; }
            }
            let instagram=null;
            if (row.instagram_payload) {
              try {
                const payload=await decryptObject(row.instagram_payload,env);
                instagram={accounts:(payload.instagram_accounts||[]).map(account=>({id:String(account.id||""),username:account.username||null}))};
              } catch { instagram={error:"تعذر قراءة بيانات Instagram المشفّرة."}; }
            }
            requests.push({user_id:row.user_id,status:row.status,created_at:row.created_at,updated_at:row.updated_at,username:row.username,meta,instagram});
          }
          return json({requests});
        }
        if (path === "/api/owner/requests/decision" && request.method === "POST") {
          let body; try { body=await request.json(); } catch { return json({error:"الطلب غير صالح."},400); }
          const userId=Number(body.user_id), status=String(body.status||"");
          if (!Number.isSafeInteger(userId)||userId<1||!["approved","rejected"].includes(status)) return json({error:"قرار الموافقة غير صالح."},400);
          const existing=await env.DB.prepare("SELECT status FROM connection_access_requests WHERE user_id=?").bind(userId).first();
          if (!existing) return json({error:"لم يتم العثور على طلب المستخدم."},404);
          if (status==="approved") {
            const pendingMeta=await env.DB.prepare("SELECT encrypted_payload FROM pending_meta_connections WHERE user_id=?").bind(userId).first();
            const pendingInstagram=await env.DB.prepare("SELECT encrypted_payload FROM pending_instagram_connections WHERE user_id=?").bind(userId).first();
            if (!pendingMeta && !pendingInstagram) return json({error:"لم يكمل المستخدم تسجيل الدخول إلى Facebook أو Instagram بعد. لا يمكن الموافقة قبل استلام بيانات الحساب."},409);
            const statements=[];
            if (pendingMeta) statements.push(env.DB.prepare("INSERT INTO connections(user_id,provider,encrypted_payload,updated_at) VALUES(?,'meta',?,?) ON CONFLICT(user_id,provider) DO UPDATE SET encrypted_payload=excluded.encrypted_payload,updated_at=excluded.updated_at").bind(userId,pendingMeta.encrypted_payload,Date.now()));
            if (pendingInstagram) statements.push(env.DB.prepare("INSERT INTO connections(user_id,provider,encrypted_payload,updated_at) VALUES(?,'instagram',?,?) ON CONFLICT(user_id,provider) DO UPDATE SET encrypted_payload=excluded.encrypted_payload,updated_at=excluded.updated_at").bind(userId,pendingInstagram.encrypted_payload,Date.now()));
            statements.push(env.DB.prepare("UPDATE connection_access_requests SET status='approved',updated_at=? WHERE user_id=?").bind(Date.now(),userId));
            statements.push(env.DB.prepare("DELETE FROM pending_meta_connections WHERE user_id=?").bind(userId));
            statements.push(env.DB.prepare("DELETE FROM pending_instagram_connections WHERE user_id=?").bind(userId));
            await env.DB.batch(statements);
          } else {
            await env.DB.batch([
              env.DB.prepare("UPDATE connection_access_requests SET status='rejected',updated_at=? WHERE user_id=?").bind(Date.now(),userId),
              env.DB.prepare("DELETE FROM pending_meta_connections WHERE user_id=?").bind(userId),
              env.DB.prepare("DELETE FROM pending_instagram_connections WHERE user_id=?").bind(userId)
            ]);
          }
          return json({ok:true});
        }
        return json({error:"مسار الإدارة غير موجود."},404);
      }
      const user = await currentUser(request, env);
      if (path === "/logout" && request.method === "POST") {
        if (user) { const token = cookies(request)[COOKIE]?.split(".")[0]; if (token) await env.DB.prepare("DELETE FROM sessions WHERE token_hash=?").bind(await sha(token)).run(); }
        return new Response(null, { status: 303, headers: { location: "/login", "set-cookie": clearCookie() } });
      }
      if (path === "/api/access-request" && request.method === "POST") {
        if (!user) return json({error:"يرجى تسجيل الدخول."},401);
        const requestRow=await ensureAccessRequest(user.user_id,env);
        return json({status:requestRow.status,message:requestRow.status==="approved"?"تمت الموافقة على طلبك. يمكنك ربط Facebook وInstagram.":"تم إرسال طلب ربط حساباتك إلى مالك منصة نسمات القرآن. سنُعلمك عندما تتم الموافقة على طلبك."});
      }
      if (path === "/api/access-status" && request.method === "GET") {
        if (!user) return json({error:"يرجى تسجيل الدخول."},401);
        return json({request:await accessRequestStatus(user.user_id,env)});
      }
      if (path.startsWith("/api/") || path.startsWith("/connect/") || path.startsWith("/oauth/")) {
        if (!user) return json({ error: "يرجى تسجيل الدخول." }, 401);
      }
      if (path.startsWith("/api/studio/")) return handleStudioApi(request, env, user);
      if (path === "/api/me") return json({ username: user.username });
      if (path === "/api/stats" && request.method === "GET") return json(await fetchStats(user.user_id, env));
      if (path === "/api/refresh" && request.method === "POST") return json(await fetchStats(user.user_id, env, true));
      if (path === "/connect/youtube") return startOAuth(request, env, user, "youtube");
      if (path === "/connect/meta" || path === "/connect/instagram") {
        const provider = path.endsWith("/instagram") ? "instagram" : "meta";
        const access=await accessRequestStatus(user.user_id,env);
        if (access?.status!=="approved") await ensureAccessRequest(user.user_id,env);
        return startOAuth(request, env, user, provider);
      }
      if (path === "/oauth/youtube/callback") return oauthCallback(request, env, "youtube");
      if (path === "/oauth/meta/callback") return oauthCallback(request, env, "auto");
      if (path === "/api/meta/pages" && request.method === "GET") {
        const connection = await getConnection(user.user_id, "meta", env);
        if (!connection) return json({ connected: false, pages: [] });
        const pages = Array.isArray(connection.pages) && connection.pages.length
          ? connection.pages
          : (connection.page_id ? [{
              page_id: connection.page_id, page_name: connection.page_name,
              page_followers: connection.page_followers, instagram: connection.instagram
            }] : []);
        return json({
          connected: true,
          selected_page_id: String(connection.page_id || ""),
          pages: pages.map(page => ({
            id: String(page.page_id || page.id || ""),
            name: page.page_name || page.name || "Facebook Page",
            followers: page.page_followers ?? page.fan_count ?? null,
            instagram: page.instagram ? {
              id: String(page.instagram.id || ""),
              username: page.instagram.username || null
            } : null
          }))
        });
      }
      if (path === "/api/meta/select-page" && request.method === "POST") {
        let body;
        try { body = await request.json(); } catch { return json({ error: "بيانات الاختيار غير صالحة." }, 400); }
        const pageId = String(body.page_id || "");
        if (!/^\d{1,40}$/.test(pageId)) return json({ error: "معرّف الصفحة غير صالح." }, 400);
        const connection = await getConnection(user.user_id, "meta", env);
        if (!connection) return json({ error: "اربط حساب Facebook أولاً." }, 401);
        const pages = Array.isArray(connection.pages) ? connection.pages : [];
        const selected = pages.find(page => String(page.page_id || page.id) === pageId);
        if (!selected) return json({ error: "هذه الصفحة غير موجودة ضمن الصفحات التي فوّضت نسمات بالوصول إليها." }, 404);
        const next = {
          ...connection,
          page_id: String(selected.page_id || selected.id),
          page_name: selected.page_name || selected.name || "Facebook Page",
          page_token: selected.page_token,
          page_followers: selected.page_followers ?? selected.fan_count ?? null,
          instagram: selected.instagram || null
        };
        await saveConnection(user.user_id, "meta", next, env);
        await env.DB.prepare("DELETE FROM stats_cache WHERE user_id=?").bind(user.user_id).run();
        return json({ ok: true, selected_page_id: next.page_id, page_name: next.page_name,
          instagram: next.instagram ? { id: next.instagram.id, username: next.instagram.username || null } : null });
      }
      if (path === "/api/disconnect" && request.method === "POST") {
        const body = await request.json();
        if (!["youtube", "meta", "instagram"].includes(body.provider)) return json({ error: "منصة غير معروفة." }, 400);
        await env.DB.prepare("DELETE FROM connections WHERE user_id=? AND provider=?").bind(user.user_id, body.provider).run();
        await env.DB.prepare("DELETE FROM social_accounts WHERE user_id=? AND provider=?").bind(user.user_id, body.provider).run();
        await env.DB.prepare("DELETE FROM stats_cache WHERE user_id=?").bind(user.user_id).run();
        return json({ ok: true });
      }
      if (path === "/api/delete-account" && request.method === "POST") {
        const body = await request.json();
        if (body.confirm !== "DELETE") return json({ error: "لم يتم تأكيد حذف الحساب." }, 400);
        await env.DB.prepare("DELETE FROM sessions WHERE user_id=?").bind(user.user_id).run();
        await env.DB.prepare("DELETE FROM oauth_states WHERE user_id=?").bind(user.user_id).run();
        await env.DB.prepare("DELETE FROM connections WHERE user_id=?").bind(user.user_id).run();
        await env.DB.prepare("DELETE FROM pending_meta_connections WHERE user_id=?").bind(user.user_id).run();
        await env.DB.prepare("DELETE FROM pending_instagram_connections WHERE user_id=?").bind(user.user_id).run();
        await env.DB.prepare("DELETE FROM stats_cache WHERE user_id=?").bind(user.user_id).run();
        await env.DB.prepare("DELETE FROM users WHERE id=?").bind(user.user_id).run();
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json", "set-cookie": clearCookie(), "cache-control": "no-store" } });
      }
      if (path === "/api/youtube/publish" && request.method === "POST") {
        return publishYouTubeAsset(request, user, env);
      }
      if (path === "/api/meta/instagram/publish" && request.method === "POST") {
        return publishMetaAsset(request, user, env, "instagram", { json, requireEnv, getConnection });
      }
      if (path === "/api/meta/facebook/publish" && request.method === "POST") {
        return publishMetaAsset(request, user, env, "facebook", { json, requireEnv, getConnection });
      }
      if (path === "/api/social-stats" && request.method === "GET") {
        try {
          const stats = await fetchStats(user.user_id, env, url.searchParams.get("refresh") === "1");
          return json(stats);
        } catch (error) {
          console.error("Social stats fetch failed:", { user_id: user.user_id, message: error?.message || "unknown" });
          return json({ error: "تعذر تحديث إحصائيات المنصات حالياً." }, 502);
        }
      }
      if (path === "/api/connection-status") {
        const rows = await env.DB.prepare("SELECT provider FROM connections WHERE user_id=?").bind(user.user_id).all();
        const connected = new Set((rows.results || []).map(r => r.provider));
        const legacyMeta = connected.has("meta") ? await getConnection(user.user_id, "meta", env) : null;
        return json({ youtube: connected.has("youtube"), meta: connected.has("meta"), instagram: connected.has("instagram") || Boolean(legacyMeta?.instagram?.id) });
      }
      return new Response("Not found", { status: 404 });
    } catch (error) {
      console.error(error);
      return json({ error: error.message || "حدث خطأ غير متوقع." }, 500);
    }
  }
};