const express = require("express");
const path = require("path");
const session = require("express-session");
const crypto = require("crypto");
const bcrypt = require("bcrypt");
const db = require("./db");

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const production = process.env.NODE_ENV === "production";
const configuredSessionSecret = process.env.SESSION_SECRET;
if (production) app.set("trust proxy", 1);
if (configuredSessionSecret && configuredSessionSecret.length < 32) {
  throw new Error("SESSION_SECRET must contain at least 32 characters.");
}
const sessionSecret = configuredSessionSecret || crypto.randomBytes(48).toString("hex");
if (production && !configuredSessionSecret) {
  console.warn("SESSION_SECRET is missing. A temporary random secret was generated; sessions will be invalidated when this process restarts. Set SESSION_SECRET in Render for persistent sessions.");
}

app.disable("x-powered-by");
app.use(express.urlencoded({ extended: false, limit: "10kb" }));
app.use(session({
  name: "quran.sid",
  secret: sessionSecret,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: "lax",
    secure: production,
    maxAge: 1000 * 60 * 60 * 8
  }
}));

// Reject cross-origin form submissions. The session cookie also uses SameSite=Lax.
app.use((req, res, next) => {
  if (req.method === "GET" || req.method === "HEAD") return next();
  const origin = req.get("origin");
  if (origin && origin !== `${req.protocol}://${req.get("host")}`) {
    return res.status(403).send("طلب غير مسموح");
  }
  next();
});

const registrationAttempts = new Map();
const loginAttempts = new Map();
const WINDOW_MS = 15 * 60 * 1000;
const MAX_LOGIN_ATTEMPTS = 5;
const MAX_REGISTRATION_ATTEMPTS = 20;
const dummyPasswordHashPromise = bcrypt.hash("dummy-password-for-timing", 12);

function ensureCsrfToken(req) {
  if (!req.session.csrfToken) req.session.csrfToken = crypto.randomBytes(32).toString("hex");
  return req.session.csrfToken;
}

function requireCsrf(req, res, next) {
  const token = req.body.csrfToken;
  if (!token || typeof token !== "string" || token !== req.session.csrfToken) {
    return res.status(403).send("انتهت صلاحية النموذج أو أن الطلب غير صالح. أعد تحميل الصفحة وحاول مجددًا.");
  }
  next();
}

function rateLimitRegistration(req, res, next) {
  const ip = req.ip || req.socket.remoteAddress || "unknown";
  const now = Date.now();
  const recent = (registrationAttempts.get(ip) || []).filter((time) => now - time < WINDOW_MS);
  if (recent.length >= MAX_REGISTRATION_ATTEMPTS) {
    return res.status(429).send("تم تجاوز عدد محاولات التسجيل. حاول مرة أخرى بعد قليل.");
  }
  recent.push(now);
  registrationAttempts.set(ip, recent);
  next();
}

function rateLimitLogin(req, res, next) {
  const ip = req.ip || req.socket.remoteAddress || "unknown";
  const username = String(req.body.username || "").trim().toLowerCase();
  const key = ip + ":" + username;
  const now = Date.now();
  const recent = (loginAttempts.get(key) || []).filter((time) => now - time < WINDOW_MS);
  if (recent.length >= MAX_LOGIN_ATTEMPTS) {
    res.set("Retry-After", String(Math.ceil((WINDOW_MS - (now - recent[0])) / 1000)));
    return res.status(429).send("محاولات تسجيل دخول كثيرة. حاول مرة أخرى بعد قليل.");
  }
  recent.push(now);
  loginAttempts.set(key, recent);
  next();
}

function clearLoginAttempts(req) {
  const ip = req.ip || req.socket.remoteAddress || "unknown";
  const username = String(req.body.username || "").trim().toLowerCase();
  loginAttempts.delete(ip + ":" + username);
}

function requireLogin(req, res, next) {
  if (req.session.userId) return next();
  res.redirect("/");
}

function sendPage(name) {
  return (req, res) => res.sendFile(path.join(__dirname, "views", name));
}

app.get("/", sendPage("login.html"));
app.get("/register", sendPage("register.html"));
app.get("/login-token", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ csrfToken: ensureCsrfToken(req) });
});
app.get("/assets/channel.jpg", (req, res) => {
  res.sendFile(path.join(__dirname, "views", "channel.jpg"));
});

app.post("/register", rateLimitRegistration, requireCsrf, async (req, res, next) => {
  try {
    const username = String(req.body.username || "").trim();
    const password = String(req.body.password || "");
    if (!/^[\p{L}\p{N}_.-]{3,30}$/u.test(username) || password.length < 8 || Buffer.byteLength(password, "utf8") > 72) {
      return res.redirect("/register?error=invalid");
    }
    const hash = await bcrypt.hash(password, 12);
    db.run("INSERT INTO users (username, password) VALUES (?, ?)", [username, hash], function (err) {
      if (err) {
        if (err.code === "SQLITE_CONSTRAINT") return res.redirect("/register?error=exists");
        return next(err);
      }
      res.redirect("/?registered=1");
    });
  } catch (err) {
    next(err);
  }
});

app.post("/login", requireCsrf, rateLimitLogin, (req, res, next) => {
  const username = String(req.body.username || "").trim();
  const password = String(req.body.password || "");
  db.get("SELECT id, username, password FROM users WHERE username = ?", [username], async (err, user) => {
    try {
      if (err) return next(err);
      const passwordHash = user ? user.password : await dummyPasswordHashPromise;
      const passwordMatches = await bcrypt.compare(password, passwordHash);
      if (!user || !passwordMatches) return res.redirect("/?error=1");

      clearLoginAttempts(req);
      req.session.regenerate((sessionErr) => {
        if (sessionErr) return next(sessionErr);
        req.session.userId = user.id;
        req.session.username = user.username;
        req.session.csrfToken = crypto.randomBytes(32).toString("hex");
        res.redirect("/quran");
      });
    } catch (compareErr) {
      next(compareErr);
    }
  });
});

app.get("/quran", requireLogin, sendPage("quran.html"));
app.post("/logout", requireLogin, requireCsrf, (req, res, next) => {
  req.session.destroy((err) => {
    if (err) return next(err);
    res.clearCookie("quran.sid", { httpOnly: true, sameSite: "lax", secure: production });
    res.redirect("/");
  });
});

app.use((err, req, res, next) => {
  console.error(err);
  if (res.headersSent) return next(err);
  res.status(500).send("حدث خطأ غير متوقع. حاول مرة أخرى.");
});

db.ready.then(() => {
  app.listen(PORT, () => console.log(`Server running on http://localhost:${PORT}`));
}).catch((err) => {
  console.error("Could not initialize the database:", err);
  process.exitCode = 1;
});
