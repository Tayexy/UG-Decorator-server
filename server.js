
require("dotenv").config();

const express = require("express");
const cors = require("cors");
const axios = require("axios");
const fs = require("fs");
const path = require("path");
const net = require("net");

const app = express();

app.set("trust proxy", 1);

app.use(cors());

app.use(express.json({ limit: "32kb" }));

// Support navigator.sendBeacon() requests sent as text/plain.
app.use(
  express.text({
    type: "text/plain",
    limit: "32kb"
  })
);

// Convert sendBeacon text body into JSON.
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

const TELEGRAM_BOT_TOKEN =
  process.env.TELEGRAM_BOT_TOKEN;

const TELEGRAM_CHAT_ID =
  process.env.TELEGRAM_CHAT_ID;

const VISITORS_FILE = path.join(
  __dirname,
  "visitors.json"
);

// Active visitor sessions.
const sessions = new Map();

// Previously known visitor IDs.
const knownVisitors = new Set();

// Load previously saved visitor IDs.
function loadVisitors() {
  try {
    if (!fs.existsSync(VISITORS_FILE)) {
      return;
    }

    const saved = JSON.parse(
      fs.readFileSync(VISITORS_FILE, "utf8")
    );

    if (Array.isArray(saved)) {
      saved.forEach(visitorId => {
        if (typeof visitorId === "string") {
          knownVisitors.add(visitorId);
        }
      });
    }

    console.log(
      `Loaded ${knownVisitors.size} known visitors.`
    );
  } catch (error) {
    console.error(
      "Could not load visitors file:",
      error.message
    );
  }
}

// Save visitor IDs.
function saveVisitors() {
  try {
    fs.writeFileSync(
      VISITORS_FILE,
      JSON.stringify(
        [...knownVisitors],
        null,
        2
      )
    );
  } catch (error) {
    console.error(
      "Could not save visitors file:",
      error.message
    );
  }
}

loadVisitors();

// Keep text safe and prevent overly long Telegram messages.
function safeText(value, maxLength = 200) {
  if (value === undefined || value === null) {
    return "";
  }

  return String(value)
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .trim()
    .slice(0, maxLength);
}

// Validate visitor/session IDs.
function isValidId(value) {
  return (
    typeof value === "string" &&
    /^VIS-[a-zA-Z0-9-]{10,100}$/.test(value)
  );
}

// Format duration as minutes and seconds.
function formatDuration(seconds) {
  const totalSeconds = Math.max(
    0,
    Math.floor(Number(seconds) || 0)
  );

  const minutes = Math.floor(
    totalSeconds / 60
  );

  const remainingSeconds =
    totalSeconds % 60;

  if (minutes === 0) {
    return `${remainingSeconds} sec`;
  }

  return `${minutes} min ${remainingSeconds} sec`;
}

// Get current time in Lagos.
function getLagosTime() {
  return new Date().toLocaleString(
    "en-GB",
    {
      timeZone: "Africa/Lagos",
      dateStyle: "medium",
      timeStyle: "short"
    }
  );
}

// Get a short browser name from user agent.
function getBrowserName(userAgent) {
  const ua = safeText(userAgent, 500);

  if (/Edg\//i.test(ua)) {
    return "Edge";
  }

  if (/OPR\//i.test(ua)) {
    return "Opera";
  }

  if (/SamsungBrowser/i.test(ua)) {
    return "Samsung Internet";
  }

  if (/Firefox\//i.test(ua)) {
    return "Firefox";
  }

  if (/Chrome\//i.test(ua)) {
    return "Chrome";
  }

  if (/Safari\//i.test(ua)) {
    return "Safari";
  }

  return "Unknown browser";
}

// Format location sent by the frontend.
// No backend IP location lookup is performed.
function formatLocation(location) {
  if (!location || typeof location !== "object") {
    return "Location unavailable";
  }

  const parts = [
    safeText(location.city, 100),
    safeText(location.region, 100),
    safeText(location.country, 100)
  ].filter(Boolean);

  return parts.length
    ? parts.join(", ")
    : "Location unavailable";
}

// Normalize location object sent by frontend.
function normalizeLocation(location) {
  if (!location || typeof location !== "object") {
    return {
      city: "",
      region: "",
      country: "",
      countryCode: "",
      timezone: "",
      unavailable: true
    };
  }

  return {
    city: safeText(location.city, 100),
    region: safeText(location.region, 100),
    country: safeText(location.country, 100),
    countryCode: safeText(
      location.countryCode,
      10
    ),
    timezone: safeText(
      location.timezone,
      100
    ),
    unavailable: Boolean(
      location.unavailable
    )
  };
}

// Send a Telegram message.
async function sendTelegram(message) {
  if (
    !TELEGRAM_BOT_TOKEN ||
    !TELEGRAM_CHAT_ID
  ) {
    console.error(
      "Telegram environment variables are missing."
    );

    return false;
  }

  try {
    const telegramUrl =
      `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;

    const response = await axios.post(
      telegramUrl,
      {
        chat_id: TELEGRAM_CHAT_ID,
        text: message,
        disable_web_page_preview: true
      },
      {
        timeout: 15000
      }
    );

    return Boolean(
      response.data &&
      response.data.ok
    );
  } catch (error) {
    console.error(
      "Telegram notification failed:",
      error.response?.data ||
      error.message
    );

    return false;
  }
}

// Create visitor entry notification.
function createEntryMessage(session) {
  const status = session.visitorStatus;

  return (
    `🟢 WEBSITE VISITOR ENTRY\n\n` +
    `Status: ${status}\n` +
    `Visitor ID: ${session.visitorId}\n` +
    `Session ID: ${session.sessionId}\n\n` +
    `📍 Location: ${formatLocation(session.location)}\n` +
    `🌐 Browser: ${session.browser}\n` +
    `📄 Page: ${session.page}\n` +
    `🕒 Time: ${getLagosTime()}`
  );
}

// Create visitor exit notification.
function createExitMessage(session) {
  const sectionLines =
    session.sections.length > 0
      ? session.sections.map(item => {
          const section = safeText(
            item.section,
            100
          );

          const duration = formatDuration(
            item.durationSeconds
          );

          return `• ${section}: ${duration}`;
        }).join("\n")
      : "No sections recorded";

  const clickLines =
    session.clicks.length > 0
      ? session.clicks.slice(0, 15).map(item => {
          const label = safeText(
            item.label || item.target,
            100
          );

          return `• ${label}`;
        }).join("\n")
      : "No clicks recorded";

  const extraClicks =
    session.clicks.length > 15
      ? `\n…and ${session.clicks.length - 15} more`
      : "";

  return (
    `🔴 WEBSITE VISITOR EXIT\n\n` +
    `Visitor ID: ${session.visitorId}\n` +
    `Session ID: ${session.sessionId}\n\n` +
    `📍 Location: ${formatLocation(session.location)}\n` +
    `🌐 Browser: ${session.browser}\n` +
    `📄 Entry page: ${session.page}\n` +
    `⏱️ Total time: ${formatDuration(session.durationSeconds)}\n` +
    `🖱️ Clicks: ${session.clicks.length}\n\n` +
    `📌 SECTIONS VISITED\n${sectionLines}\n\n` +
    `🖱️ CLICKED ITEMS\n${clickLines}${extraClicks}\n\n` +
    `🚪 Exit reason: ${safeText(session.exitReason, 50)}\n` +
    `🕒 Exit time: ${getLagosTime()}`
  );
}

// Finalize visitor session and send exit report.
async function finalizeSession(sessionId) {
  const session = sessions.get(sessionId);

  if (!session) {
    return;
  }

  // Remove first to prevent duplicate exit notifications.
  sessions.delete(sessionId);

  const message = createExitMessage(session);

  await sendTelegram(message);

  console.log(
    `Visitor session finalized: ${sessionId}`
  );
}

// Home/status endpoint.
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
      location
    } = req.body || {};

    if (
      !isValidId(visitorId) ||
      !isValidId(sessionId)
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid visitor ID or session ID."
      });
    }

    // Prevent duplicate entry for the same session.
    if (sessions.has(sessionId)) {
      return res.json({
        success: true,
        message: "Visitor session already exists."
      });
    }

    const isReturningVisitor =
      knownVisitors.has(visitorId);

    const visitorStatus =
      isReturningVisitor
        ? "RETURNING VISITOR"
        : "NEW VISITOR";

    knownVisitors.add(visitorId);

    saveVisitors();

    const visitorLocation =
      normalizeLocation(location);

    const session = {
      visitorId,
      sessionId,
      visitorStatus,
      browser: getBrowserName(browser),
      page: safeText(page || "/", 200),
      location: visitorLocation,
      startedAt: Number(startedAt) || Date.now(),
      lastHeartbeatAt: Date.now(),
      exitRequestedAt: null,
      durationSeconds: 0,
      sections: [],
      clicks: [],
      exitReason: "Unknown"
    };

    sessions.set(sessionId, session);

    const entryMessage =
      createEntryMessage(session);

    await sendTelegram(entryMessage);

    console.log(
      `Visitor entry recorded: ${sessionId}`
    );

    return res.json({
      success: true,
      visitorStatus,
      location: visitorLocation,
      message: "Visitor entry recorded."
    });
  } catch (error) {
    console.error(
      "Visitor entry error:",
      error.message
    );

    return res.status(500).json({
      success: false,
      message: "Could not record visitor entry."
    });
  }
});

// Visitor heartbeat endpoint.
app.post("/visitor-heartbeat", (req, res) => {
  const { sessionId, lastActivityAt } =
    req.body || {};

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

  if (lastActivityAt) {
    session.lastActivityAt =
      Number(lastActivityAt) || Date.now();
  }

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

    session.durationSeconds =
      Math.max(
        0,
        Math.floor(
          Number(durationSeconds) || 0
        )
      );

    session.sections =
      Array.isArray(sections)
        ? sections.slice(0, 100).map(item => ({
            section: safeText(
              item.section,
              100
            ),
            durationSeconds: Math.max(
              0,
              Math.floor(
                Number(item.durationSeconds) || 0
              )
            )
          }))
        : [];

    session.clicks =
      Array.isArray(clicks)
        ? clicks.slice(0, 100).map(item => ({
            label: safeText(
              item.label,
              100
            ),
            target: safeText(
              item.target,
              200
            ),
            time: safeText(
              item.time,
              50
            )
          }))
        : [];

    session.exitReason =
      safeText(exitReason || "pagehide", 50);

    session.exitTime =
      safeText(exitTime, 50);

    session.exitRequestedAt = Date.now();

    console.log(
      `Visitor exit requested: ${sessionId}`
    );

    return res.json({
      success: true,
      message: "Visitor exit recorded."
    });
  } catch (error) {
    console.error(
      "Visitor exit error:",
      error.message
    );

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
    // Finalize after exit request has been pending
    // for 20 seconds to allow final data to arrive.
    if (
      session.exitRequestedAt &&
      now - session.exitRequestedAt >= 20000
    ) {
      finalizeSession(sessionId);
      continue;
    }

    // If the browser closes unexpectedly, finalize
    // after 75 seconds without a heartbeat.
    if (
      now - session.lastHeartbeatAt >= 75000
    ) {
      session.exitReason =
        "Heartbeat timeout";

      session.durationSeconds = Math.max(
        0,
        Math.floor(
          (now - session.startedAt) / 1000
        )
      );

      finalizeSession(sessionId);
    }
  }
}, 15000);

// Handle server errors.
app.use((error, req, res, next) => {
  console.error(
    "Server error:",
    error.message
  );

  if (res.headersSent) {
    return next(error);
  }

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
