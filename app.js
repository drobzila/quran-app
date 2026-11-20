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

const attempts = new Map();
function limitAttempts(req, res, next) {
  const now = Date.now();
  const key = req.ip;
  const recent = (attempts.get(key) || []).filter((time) => now - time < 15 * 60 * 1000);
  if (recent.length >= 20) return res.status(429).send("محاولات كثيرة. حاول مرة أخرى بعد قليل.");
  recent.push(now);
  attempts.set(key, recent);
  next();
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
app.get("/assets/channel.jpg", (req, res) => {
  res.sendFile(path.join(__dirname, "views", "channel.jpg"));
});

app.post("/register", limitAttempts, async (req, res, next) => {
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

app.post("/login", limitAttempts, (req, res, next) => {
  const username = String(req.body.username || "").trim();
  const password = String(req.body.password || "");
  db.get("SELECT id, username, password FROM users WHERE username = ?", [username], async (err, user) => {
    try {
      if (err) return next(err);
      if (!user || !(await bcrypt.compare(password, user.password))) {
        return res.redirect("/?error=1");
      }
      req.session.regenerate((sessionErr) => {
        if (sessionErr) return next(sessionErr);
        req.session.userId = user.id;
        req.session.username = user.username;
        res.redirect("/quran");
      });
    } catch (compareErr) {
      next(compareErr);
    }
  });
});

app.get("/quran", requireLogin, sendPage("quran.html"));
app.post("/logout", requireLogin, (req, res, next) => {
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
