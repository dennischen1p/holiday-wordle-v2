import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import pg from "pg";
import { VALID_WORDS } from "./words.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function required(name) {
  const value = process.env[name];
  if (!value) {
    console.error(`Missing required environment variable: ${name}`);
    process.exit(1);
  }
  return value;
}

const PORT = Number(process.env.PORT || 3000);
const DATABASE_URL = required("DATABASE_URL");
const GOOGLE_CLIENT_ID = required("GOOGLE_CLIENT_ID");
const SESSION_SECRET = required("SESSION_SECRET");
const ANSWER = (process.env.WORDLE_ANSWER || "CAROL").trim().toUpperCase();
const PUZZLE_ID = (process.env.PUZZLE_ID || "day-1").trim();
const ALLOWED_DOMAINS = new Set(
  (process.env.ALLOWED_EMAIL_DOMAINS || "agilebits.com")
    .split(",")
    .map((domain) => domain.trim().toLowerCase())
    .filter(Boolean),
);
const ADMIN_EMAILS = new Set(
  (process.env.ADMIN_EMAILS || "")
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean),
);
const LOCAL_DEV = process.env.LOCAL_DEV === "true";
const MAX_ATTEMPTS = 6;
const SESSION_COOKIE = "holiday_wordle_session";
const SESSION_DAYS = 7;

if (!/^[A-Z]{5}$/.test(ANSWER)) {
  console.error("WORDLE_ANSWER must be exactly five letters.");
  process.exit(1);
}
VALID_WORDS.add(ANSWER);

const pool = new pg.Pool({
  connectionString: DATABASE_URL,
  ssl: process.env.DATABASE_SSL === "true" ? { rejectUnauthorized: false } : false,
});

const SCHEMA = `
CREATE TABLE IF NOT EXISTS wordle_games (
  id SERIAL PRIMARY KEY,
  puzzle_id TEXT NOT NULL,
  email TEXT NOT NULL,
  name TEXT NOT NULL,
  guesses TEXT[] NOT NULL DEFAULT '{}',
  solved BOOLEAN NOT NULL DEFAULT FALSE,
  completed BOOLEAN NOT NULL DEFAULT FALSE,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  UNIQUE (puzzle_id, email)
);
`;

function statusForGuess(guess, target) {
  const statuses = Array(5).fill("absent");
  const remaining = {};
  for (let i = 0; i < 5; i += 1) {
    if (guess[i] === target[i]) {
      statuses[i] = "correct";
    } else {
      remaining[target[i]] = (remaining[target[i]] || 0) + 1;
    }
  }
  for (let i = 0; i < 5; i += 1) {
    if (statuses[i] === "correct") continue;
    if ((remaining[guess[i]] || 0) > 0) {
      statuses[i] = "present";
      remaining[guess[i]] -= 1;
    }
  }
  return statuses;
}

function serializeGame(row) {
  const guesses = row?.guesses || [];
  return {
    rows: guesses.map((guess) => ({ guess, statuses: statusForGuess(guess, ANSWER) })),
    attempts: guesses.length,
    maxAttempts: MAX_ATTEMPTS,
    solved: Boolean(row?.solved),
    completed: Boolean(row?.completed),
  };
}

function sign(value) {
  return crypto.createHmac("sha256", SESSION_SECRET).update(value).digest("base64url");
}

function createSessionToken(user) {
  const payload = Buffer.from(
    JSON.stringify({ email: user.email, name: user.name, exp: Date.now() + SESSION_DAYS * 86400000 }),
  ).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

function parseCookies(header = "") {
  const cookies = {};
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    try {
      cookies[key] = decodeURIComponent(value);
    } catch {
      cookies[key] = value;
    }
  }
  return cookies;
}

function readSession(req) {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (!token) return null;
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return null;
  const actual = Buffer.from(signature);
  const expected = Buffer.from(sign(payload));
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!data.exp || data.exp < Date.now() || !data.email) return null;
    return { email: data.email, name: data.name || data.email };
  } catch {
    return null;
  }
}

function requireUser(req, res, next) {
  const user = readSession(req);
  if (!user) {
    res.status(401).json({ error: "Please sign in to play." });
    return;
  }
  req.user = user;
  next();
}

function requireAdmin(req, res, next) {
  if (!ADMIN_EMAILS.has(req.user.email)) {
    res.status(403).json({ error: "Admin access required." });
    return;
  }
  next();
}

async function verifyGoogleCredential(credential) {
  const response = await fetch(
    `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`,
  );
  if (!response.ok) throw new Error("Google sign-in could not be verified.");
  const token = await response.json();
  const email = String(token.email || "").toLowerCase();
  const domain = email.split("@")[1] || "";
  const hostedDomain = String(token.hd || "").toLowerCase();

  if (token.aud !== GOOGLE_CLIENT_ID) throw new Error("Google sign-in was issued for a different app.");
  if (!["accounts.google.com", "https://accounts.google.com"].includes(token.iss)) {
    throw new Error("Google sign-in has an invalid issuer.");
  }
  if (token.email_verified !== true && token.email_verified !== "true") {
    throw new Error("Your Google email address is not verified.");
  }
  if (Number(token.exp) * 1000 < Date.now()) throw new Error("Google sign-in has expired.");
  if (!ALLOWED_DOMAINS.has(domain) || hostedDomain !== domain) {
    throw new Error("Please sign in with your company Google account.");
  }
  return { email, name: token.name || email.split("@")[0] };
}

async function ensureGame(client, user) {
  await client.query(
    `INSERT INTO wordle_games (puzzle_id, email, name)
     VALUES ($1, $2, $3)
     ON CONFLICT (puzzle_id, email) DO NOTHING`,
    [PUZZLE_ID, user.email, user.name],
  );
}

function csvCell(value) {
  const text = value === null || value === undefined ? "" : String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

async function getAdminResults() {
  const { rows } = await pool.query(
    `SELECT name, email, cardinality(guesses) AS attempts, solved, completed, started_at, completed_at
     FROM wordle_games
     WHERE puzzle_id = $1
     ORDER BY solved DESC, cardinality(guesses) ASC, completed_at ASC NULLS LAST, name ASC`,
    [PUZZLE_ID],
  );
  return rows.map((row) => {
    const attempts = Number(row.attempts || 0);
    const participation = attempts > 0 ? 2 : 0;
    const firstTry = row.solved && attempts === 1 ? 5 : 0;
    let status = "Opened only";
    if (row.solved) status = "Solved";
    else if (row.completed) status = "Not solved";
    else if (attempts > 0) status = "In progress";
    return {
      name: row.name,
      email: row.email,
      attempts,
      solved: row.solved,
      status,
      startedAt: row.started_at,
      completedAt: row.completed_at,
      participationBonusly: participation,
      firstTryBonusly: firstTry,
      totalBonusly: participation + firstTry,
    };
  });
}

const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "10kb" }));
app.use(express.static(path.join(__dirname, "public")));

app.get("/healthz", async (_req, res) => {
  await pool.query("SELECT 1");
  res.json({ ok: true });
});

app.get("/api/config", (_req, res) => {
  res.json({
    googleClientId: GOOGLE_CLIENT_ID,
    allowedDomains: [...ALLOWED_DOMAINS],
    maxAttempts: MAX_ATTEMPTS,
  });
});

app.post("/api/auth/google", async (req, res) => {
  try {
    const credential = String(req.body?.credential || "");
    if (!credential) {
      res.status(400).json({ error: "Missing Google credential." });
      return;
    }
    const user = await verifyGoogleCredential(credential);
    res.cookie(SESSION_COOKIE, createSessionToken(user), {
      httpOnly: true,
      secure: !LOCAL_DEV,
      sameSite: "lax",
      maxAge: SESSION_DAYS * 86400000,
      path: "/",
    });
    res.json({ user: { ...user, isAdmin: ADMIN_EMAILS.has(user.email) } });
  } catch (error) {
    res.status(401).json({ error: error.message || "Sign-in failed." });
  }
});

app.post("/api/logout", (_req, res) => {
  res.clearCookie(SESSION_COOKIE, { path: "/" });
  res.json({ ok: true });
});

app.get("/api/me", (req, res) => {
  const user = readSession(req);
  res.json({ user: user ? { ...user, isAdmin: ADMIN_EMAILS.has(user.email) } : null });
});

app.get("/api/game", requireUser, async (req, res, next) => {
  try {
    await ensureGame(pool, req.user);
    const { rows } = await pool.query(
      "SELECT * FROM wordle_games WHERE puzzle_id = $1 AND email = $2",
      [PUZZLE_ID, req.user.email],
    );
    res.json({ game: serializeGame(rows[0]) });
  } catch (error) {
    next(error);
  }
});

app.post("/api/guess", requireUser, async (req, res, next) => {
  const guess = String(req.body?.guess || "").trim().toUpperCase();
  if (!/^[A-Z]{5}$/.test(guess)) {
    res.status(400).json({ error: "Your guess must contain five letters." });
    return;
  }
  if (!VALID_WORDS.has(guess)) {
    res.status(400).json({ error: "That is not in the word list. Try another five-letter word." });
    return;
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await ensureGame(client, req.user);
    const { rows } = await client.query(
      "SELECT * FROM wordle_games WHERE puzzle_id = $1 AND email = $2 FOR UPDATE",
      [PUZZLE_ID, req.user.email],
    );
    const game = rows[0];
    if (game.completed) {
      await client.query("ROLLBACK");
      res.status(409).json({ error: "You have already completed this Wordle.", game: serializeGame(game) });
      return;
    }

    const guesses = [...game.guesses, guess];
    const solved = guess === ANSWER;
    const completed = solved || guesses.length >= MAX_ATTEMPTS;
    const updated = await client.query(
      `UPDATE wordle_games
       SET guesses = $1,
           solved = $2::boolean,
           completed = $3::boolean,
           completed_at = CASE WHEN $3::boolean THEN NOW() ELSE NULL END,
           name = $4
       WHERE id = $5
       RETURNING *`,
      [guesses, solved, completed, req.user.name, game.id],
    );
    await client.query("COMMIT");
    res.json({ game: serializeGame(updated.rows[0]) });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    next(error);
  } finally {
    client.release();
  }
});

app.get("/api/leaderboard", requireUser, async (req, res, next) => {
  try {
    const leaders = await pool.query(
      `SELECT name, email, cardinality(guesses) AS attempts, completed_at
       FROM wordle_games
       WHERE puzzle_id = $1 AND solved
       ORDER BY cardinality(guesses) ASC, completed_at ASC
       LIMIT 25`,
      [PUZZLE_ID],
    );
    const stats = await pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE cardinality(guesses) > 0) AS participants,
         COUNT(*) FILTER (WHERE solved) AS solved
       FROM wordle_games
       WHERE puzzle_id = $1`,
      [PUZZLE_ID],
    );
    res.json({
      leaders: leaders.rows.map((row, index) => ({
        rank: index + 1,
        name: row.name,
        attempts: Number(row.attempts),
        completedAt: row.completed_at,
        isYou: row.email === req.user.email,
      })),
      participants: Number(stats.rows[0].participants),
      solved: Number(stats.rows[0].solved),
    });
  } catch (error) {
    next(error);
  }
});

app.get("/api/admin/results", requireUser, requireAdmin, async (_req, res, next) => {
  try {
    res.json({ results: await getAdminResults() });
  } catch (error) {
    next(error);
  }
});

app.get("/api/admin/results.csv", requireUser, requireAdmin, async (_req, res, next) => {
  try {
    const results = await getAdminResults();
    const header = [
      "Name",
      "Email",
      "Status",
      "Attempts",
      "Started at",
      "Completed at",
      "Participation Bonusly",
      "First-try Bonusly",
      "Total Bonusly",
    ];
    const lines = [header.join(",")].concat(
      results.map((row) =>
        [
          row.name,
          row.email,
          row.status,
          row.attempts,
          row.startedAt?.toISOString?.() || row.startedAt,
          row.completedAt?.toISOString?.() || row.completedAt || "",
          row.participationBonusly,
          row.firstTryBonusly,
          row.totalBonusly,
        ]
          .map(csvCell)
          .join(","),
      ),
    );
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="holiday-wordle-${PUZZLE_ID}.csv"`);
    res.send(lines.join("\n"));
  } catch (error) {
    next(error);
  }
});

app.post("/api/admin/reset", requireUser, requireAdmin, async (req, res, next) => {
  try {
    const email = String(req.body?.email || "").trim().toLowerCase();
    if (!email) {
      res.status(400).json({ error: "Enter an email address to reset." });
      return;
    }
    const result = await pool.query("DELETE FROM wordle_games WHERE puzzle_id = $1 AND email = $2", [
      PUZZLE_ID,
      email,
    ]);
    res.json({ ok: true, deleted: result.rowCount });
  } catch (error) {
    next(error);
  }
});

app.use((error, _req, res, _next) => {
  console.error(error);
  res.status(500).json({ error: "Something went wrong. Please try again." });
});

await pool.query(SCHEMA);
app.listen(PORT, () => {
  console.log(`Holiday Wordle listening on port ${PORT} for puzzle ${PUZZLE_ID}`);
});
