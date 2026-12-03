
require("dotenv").config();

const express = require("express");
const cors = require("cors");
const axios = require("axios");
const fs = require("fs");
const path = require("path");

const app = express();
app.set("trust proxy", 1);
app.use(cors());
app.use(express.json({ limit: "32kb" }));
app.use(express.text({ type: "text/plain", limit: "32kb" }));

// Support navigator.sendBeacon() requests sent as text/plain.
app.use((req, res, next) => {
  if (typeof req.body === "string") {
    try {
      req.body = JSON.parse(req.body);
    } catch {
      req.body = {};
    }
  }
  next();
});

const PORT = process.env.PORT || 3001;
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const VISITORS_FILE = path.join(__dirname, "visitors.json");

const sessions = new Map();
const knownVisitors = new Set();

function loadVisitors() {
  try {
    if (!fs.existsSync(VISITORS_FILE)) return;

    const saved = JSON.parse(
      fs.readFileSync(VISITORS_FILE, "utf8")
    );

    if (Array.isArray(saved)) {
      saved.forEach(id => {
        if (typeof id === "string") {
          knownVisitors.add(id);
        }
      });
    }

    console.log(`Loaded ${knownVisitors.size} known visitors.`);
  } catch (error) {
    console.error(
      "Could not load visitors file:",
      error.message
    );
  }
}

function saveVisitors() {
  try {
    fs.writeFileSync(
      VISITORS_FILE,
      JSON.stringify([...knownVisitors], null, 2)
    );
  } catch (error) {
    console.error(
      "Could not save visitors file:",
      error.message
    );
  }
}

loadVisitors();

function safeText(value, maxLength = 200) {
  if (value === undefined || value === null) return "";

  return String(value)
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .trim()
    .slice(0, maxLength);
}

function isValidId(value) {
  return (
    typeof value === "string" &&
    /^VIS-[a-zA-Z0-9-]{10,100}$/.test(value)
  );
}

function formatDuration(seconds) {
  const total = Math.max(
    0,
    Math.floor(Number(seconds) || 0)
  );

  const minutes = Math.floor(total / 60);
  const remaining = total % 60;

  return minutes === 0
    ? `${remaining} sec`
    : `${minutes} min ${remaining} sec`;
}

function getBrowserName(userAgent) {
  const ua = safeText(userAgent, 500);

  if (/Edg\//i.test(ua)) return "Edge";
  if (/OPR\//i.test(ua)) return "Opera";
  if (/SamsungBrowser/i.test(ua)) return "Samsung Internet";
  if (/Firefox\//i.test(ua)) return "Firefox";
  if (/Chrome\//i.test(ua)) return "Chrome";
  if (/Safari\//i.test(ua)) return "Safari";

  return "Unknown browser";
}

function normalizeLocation(location) {
  if (!location || typeof location !== "object") {
    return {
      city: "",
      region: "",
      country: "",
      countryCode: "",
      unavailable: true
    };
  }

  return {
    city: safeText(location.city, 100),
    region: safeText(location.region, 100),
    country: safeText(location.country, 100),
    countryCode: safeText(location.countryCode, 10),
    unavailable: Boolean(location.unavailable)
  };
}

function formatLocation(location) {
  if (!location) return "Location unavailable";

  const parts = [
    location.city,
    location.region,
    location.country
  ].filter(Boolean);

  return parts.length
    ? parts.join(", ")
    : "Location unavailable";
}

// Format time using the visitor's browser time zone.
// No location or time zone is hardcoded.
function formatVisitorTime(timestamp, timeZone) {
  const date = new Date(Number(timestamp) || Date.now());

  let validTimeZone = "UTC";

  if (typeof timeZone === "string" && timeZone.trim()) {
    try {
      new Intl.DateTimeFormat("en-GB", {
        timeZone: timeZone.trim()
      }).format(date);

      validTimeZone = timeZone.trim();
    } catch {
      validTimeZone = "UTC";
    }
  }

  const formatted = new Intl.DateTimeFormat("en-GB", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: validTimeZone
  }).format(date);

  return `${formatted} (${validTimeZone})`;
}

async function sendTelegram(message) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
    console.error("Telegram environment variables are missing.");
    return false;
  }

  try {
    const url =
      `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;

    const response = await axios.post(
      url,
      {
        chat_id: TELEGRAM_CHAT_ID,
        text: message,
        disable_web_page_preview: true
      },
      { timeout: 15000 }
    );

    return Boolean(response.data && response.data.ok);
  } catch (error) {
    console.error(
      "Telegram notification failed:",
      error.response?.data || error.message
    );

    return false;
  }
}

function createEntryMessage(session) {
  return [
    "🟢 WEBSITE VISITOR ENTRY",
    "",
    `Visitor: ${session.visitorStatus}`,
    `📍 Location: ${formatLocation(session.location)}`,
    `🌐 Browser: ${session.browser}`,
    `📄 Page: ${session.page}`,
    `🕒 Visitor local time: ${formatVisitorTime(
      Date.now(),
      session.timeZone
    )}`
  ].join("\n");
}

function createExitMessage(session) {
  const sectionLines = session.sections.length
    ? session.sections
        .map(item =>
          `• ${safeText(item.section, 100)}: ${formatDuration(item.durationSeconds)}`
        )
        .join("\n")
    : "No sections recorded";

  const clickLines = session.clicks.length
    ? session.clicks
        .slice(0, 15)
        .map(item =>
          `• ${safeText(item.label || item.target, 100)}`
        )
        .join("\n")
    : "No clicks recorded";

  const extraClicks =
    session.clicks.length > 15
      ? `\n…and ${session.clicks.length - 15} more`
      : "";

  return [
    "🔴 WEBSITE VISITOR EXIT",
    "",
    `Visitor: ${session.visitorStatus}`,
    `📍 Location: ${formatLocation(session.location)}`,
    `🌐 Browser: ${session.browser}`,
    `📄 Entry page: ${session.page}`,
    `⏱️ Total time: ${formatDuration(session.durationSeconds)}`,
    `🖱️ Clicks: ${session.clicks.length}`,
    "",
    "📌 SECTIONS VISITED",
    sectionLines,
    "",
    "🖱️ CLICKED ITEMS",
    `${clickLines}${extraClicks}`,
    "",
    `🚪 Exit reason: ${safeText(session.exitReason, 50)}`,
    `🕒 Visitor local exit time: ${formatVisitorTime(
      session.exitTimestamp || Date.now(),
      session.timeZone
    )}`
  ].join("\n");
}

async function finalizeSession(sessionId) {
  const session = sessions.get(sessionId);

  if (!session) return;

  sessions.delete(sessionId);

  await sendTelegram(createExitMessage(session));

  console.log("Visitor session finalized.");
}

app.get("/", (req, res) => {
  res.json({
    success: true,
    message: "UG Decorator visitor tracking server is running."
  });
});

// Visitor entry endpoint.
app.post("/visitor-entry", async (req, res) => {
  try {
    const {
      visitorId,
      sessionId,
      browser,
      page,
      startedAt,
      location,
      timeZone
    } = req.body || {};

    if (!isValidId(visitorId) || !isValidId(sessionId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid visitor or session ID."
      });
    }

    if (sessions.has(sessionId)) {
      return res.json({
        success: true,
        message: "Visitor session already exists."
      });
    }

    const returning = knownVisitors.has(visitorId);

    const visitorStatus = returning
      ? "RETURNING VISITOR"
      : "NEW VISITOR";

    knownVisitors.add(visitorId);
    saveVisitors();

    const session = {
      visitorId,
      sessionId,
      visitorStatus,
      browser: getBrowserName(browser),
      page: safeText(page || "/", 200),
      location: normalizeLocation(location),
      timeZone: safeText(timeZone, 100),
      startedAt: Number(startedAt) || Date.now(),
      lastHeartbeatAt: Date.now(),
      exitRequestedAt: null,
      durationSeconds: 0,
      sections: [],
      clicks: [],
      exitReason: "Unknown",
      exitTimestamp: null
    };

    sessions.set(sessionId, session);

    await sendTelegram(createEntryMessage(session));

    console.log(`Visitor entry recorded: ${visitorStatus}`);

    return res.json({
      success: true,
      visitorStatus,
      message: "Visitor entry recorded."
    });
  } catch (error) {
    console.error("Visitor entry error:", error.message);

    return res.status(500).json({
      success: false,
      message: "Could not record visitor entry."
    });
  }
});

// Visitor heartbeat endpoint.
app.post("/visitor-heartbeat", (req, res) => {
  const { sessionId } = req.body || {};

  if (!isValidId(sessionId)) {
    return res.status(400).json({
      success: false,
      message: "Invalid session ID."
    });
  }

  const session = sessions.get(sessionId);

  if (!session) {
    return res.status(404).json({
      success: false,
      message: "Visitor session not found."
    });
  }

  session.lastHeartbeatAt = Date.now();

  return res.json({
    success: true,
    message: "Heartbeat received."
  });
});

// Visitor exit endpoint.
app.post("/visitor-exit", (req, res) => {
  try {
    const {
      sessionId,
      durationSeconds,
      sections,
      clicks,
      exitReason,
      exitTime
    } = req.body || {};

    if (!isValidId(sessionId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid session ID."
      });
    }

    const session = sessions.get(sessionId);

    if (!session) {
      return res.status(404).json({
        success: false,
        message: "Visitor session not found."
      });
    }

    session.durationSeconds = Math.max(
      0,
      Math.floor(Number(durationSeconds) || 0)
    );

    session.sections = Array.isArray(sections)
      ? sections.slice(0, 100).map(item => ({
          section: safeText(item.section, 100),
          durationSeconds: Math.max(
            0,
            Math.floor(Number(item.durationSeconds) || 0)
          )
        }))
      : [];

    session.clicks = Array.isArray(clicks)
      ? clicks.slice(0, 100).map(item => ({
          label: safeText(item.label, 100),
          target: safeText(item.target, 200),
          time: safeText(item.time, 50)
        }))
      : [];

    session.exitReason = safeText(
      exitReason || "pagehide",
      50
    );

    session.exitTimestamp = Number(exitTime) || Date.now();
    session.exitRequestedAt = Date.now();

    return res.json({
      success: true,
      message: "Visitor exit recorded."
    });
  } catch (error) {
    console.error("Visitor exit error:", error.message);

    return res.status(500).json({
      success: false,
      message: "Could not record visitor exit."
    });
  }
});

// Periodically finalize sessions.
setInterval(() => {
  const now = Date.now();

  for (const [sessionId, session] of sessions) {
    if (
      session.exitRequestedAt &&
      now - session.exitRequestedAt >= 20000
    ) {
      finalizeSession(sessionId);
      continue;
    }

    if (now - session.lastHeartbeatAt >= 75000) {
      session.exitReason = "Heartbeat timeout";

      session.durationSeconds = Math.max(
        0,
        Math.floor((now - session.startedAt) / 1000)
      );

      session.exitTimestamp = now;

      finalizeSession(sessionId);
    }
  }
}, 15000);

// Handle server errors.
app.use((error, req, res, next) => {
  console.error("Server error:", error.message);

  if (res.headersSent) return next(error);

  res.status(500).json({
    success: false,
    message: "Internal server error."
  });
});

app.listen(PORT, () => {
  console.log(
    `UG Decorator tracking server running on port ${PORT}`
  );
});
