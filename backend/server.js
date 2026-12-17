const express = require("express");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, ".env") });

const { GoogleGenerativeAI } = require("@google/generative-ai");

const app = express();
const PORT = process.env.PORT || 3000;

// -------------------------------
// Middleware
// -------------------------------

// Restrict CORS to the extension and explicitly allowed origins.
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

app.use((req, res, next) => {
  const origin = req.headers.origin;

  if (origin && origin.startsWith("chrome-extension://")) {
    // Extension popups are the normal client.
    res.setHeader("Access-Control-Allow-Origin", origin);
  } else if (origin && ALLOWED_ORIGINS.length > 0 && !ALLOWED_ORIGINS.includes(origin)) {
    return res.status(403).json({ error: "Origin not allowed." });
  } else {
    // Non-browser clients (curl, tests) carry no Origin header.
    res.setHeader("Access-Control-Allow-Origin", origin || "*");
  }

  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");

  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }

  next();
});

app.use(express.json({ limit: "10mb" }));

// ----- Rate limiting (in-memory, per IP) -----
const RATE_LIMIT_MAX = parseInt(process.env.RATE_LIMIT_MAX, 10) || 20;
const RATE_LIMIT_WINDOW_MS = parseInt(process.env.RATE_LIMIT_WINDOW_MS, 10) || 60 * 1000;
const rateBuckets = new Map();

function rateLimit(req, res, next) {
  const now = Date.now();
  const ip = req.ip || req.socket.remoteAddress || "unknown";
  const bucket = rateBuckets.get(ip);

  if (!bucket || now - bucket.start >= RATE_LIMIT_WINDOW_MS) {
    rateBuckets.set(ip, { start: now, count: 1 });
    return next();
  }

  bucket.count += 1;
  if (bucket.count > RATE_LIMIT_MAX) {
    return res.status(429).json({ error: "Too many requests. Please try again later." });
  }

  return next();
}

// Clean up expired buckets periodically.
setInterval(
  () => {
    const now = Date.now();
    for (const [ip, bucket] of rateBuckets) {
      if (now - bucket.start >= RATE_LIMIT_WINDOW_MS) {
        rateBuckets.delete(ip);
      }
    }
  },
  5 * 60 * 1000
);

// ----- Optional shared-token authentication -----
// If APP_TOKEN is set, every API request must present
// `Authorization: Bearer <APP_TOKEN>` or it is rejected (401).
function requireAuth(req, res, next) {
  const token = process.env.APP_TOKEN;
  if (!token) {
    return next();
  }

  const header = req.headers.authorization || "";
  const provided = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!provided || provided !== token) {
    return res.status(401).json({ error: "Unauthorized. Missing or invalid server token." });
  }

  return next();
}

// -------------------------------
// POST /api/summarize
// Receives webpage text, sends to Gemini, returns summary
// -------------------------------
app.post("/api/summarize", requireAuth, rateLimit, async (req, res) => {
  try {
    const { text, model: reqModel, apiKey: reqApiKey } = req.body;

    // Validate input
    if (!text || text.trim().length === 0) {
      return res.status(400).json({ error: "No text provided to summarize." });
    }

    const summary = await summarizeWithGemini(text, reqModel, reqApiKey);

    res.json({ summary });
  } catch (error) {
    console.error("Summarization error:", error.stack || error);
    res.status(500).json({
      error: error.message || "Failed to generate summary. Please check your API key and try again."
    });
  }
});

// -------------------------------
// Gemini (Google) Summarization
// -------------------------------
async function summarizeWithGemini(text, customModel, customApiKey) {
  const apiKey = customApiKey || process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("Gemini API key is missing. Please provide it in settings or backend env.");
  }
  const genAI = new GoogleGenerativeAI(apiKey);
  const model = genAI.getGenerativeModel({
    model: customModel || process.env.GEMINI_MODEL || "gemini-flash-lite-latest",
  });

  const prompt = `Summarize the following webpage text. Include:
- A short overview (2-3 sentences)
- 5 key points as a bullet list
- An important conclusion (1-2 sentences)

Webpage text:
${text.substring(0, 7000)}`;

  const result = await model.generateContent(prompt);
  const response = await result.response;
  return response.text().trim();
}

// -------------------------------
// Health check
// -------------------------------
app.get("/", (req, res) => {
  res.json({ status: "AI Webpage Summarizer backend is running." });
});

// Start server
if (!process.env.VERCEL) {
  app.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
    console.log("AI Provider: gemini");
  });
}

module.exports = app;
