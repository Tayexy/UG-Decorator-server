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

// Support sendBeacon requests, which may arrive as text/plain.
app.use(express.text({
  type: "text/plain",
  limit: "32kb"
}));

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

// --------------------------------------------------
// CONFIGURATION
// --------------------------------------------------

const PORT = process.env.PORT || 3000;

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT_ID = process.env.TELEGRAM_CHAT_ID;

const sessions = new Map();
const knownVisitors = new Set();

const VISITORS_FILE = path.join(__dirname, "visitors.json");

const HEARTBEAT_TIMEOUT = 75 * 1000;
const EXIT_WAIT_TIME = 20 * 1000;

// --------------------------------------------------
// LOAD SAVED VISITORS
// --------------------------------------------------

function loadVisitors() {
  try {
    if (fs.existsSync(VISITORS_FILE)) {
      const savedVisitors = JSON.parse(
        fs.readFileSync(VISITORS_FILE, "utf8")
      );

      if (Array.isArray(savedVisitors)) {
        savedVisitors.forEach(id => knownVisitors.add(id));
      }
    }
  } catch (error) {
    console.error("Could not load visitors:", error.message);
  }
}

function saveVisitors() {
  try {
    fs.writeFileSync(
      VISITORS_FILE,
      JSON.stringify([...knownVisitors], null, 2)
    );
  } catch (error) {
    console.error("Could not save visitors:", error.message);
  }
}

loadVisitors();

// --------------------------------------------------
// BROWSER NAME
// --------------------------------------------------

function getBrowserName(userAgent) {
  if (!userAgent) return "Unknown";

  const ua = String(userAgent);

  if (/Edg\//i.test(ua)) return "Edge";
  if (/OPR\/|Opera/i.test(ua)) return "Opera";
  if (/Firefox\//i.test(ua)) return "Firefox";

  if (/Chrome\//i.test(ua) && !/Edg\//i.test(ua)) {
    return "Chrome";
  }

  if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) {
    return "Safari";
  }

  return "Unknown";
}

// --------------------------------------------------
// IP-BASED LOCATION USING IPAPI.CO
// --------------------------------------------------

async function getVisitorLocation(req) {
  try {
    // Express resolves the client IP using Render's forwarded headers.
    const ip = String(req.ip || "")
      .replace(/^::ffff:/i, "")
      .trim();

    // Diagnostic logs: check these in Render Logs after a real visit.
    console.log(
      "Visitor IP detected:",
      ip
        ? `valid ${net.isIP(ip) === 4 ? "IPv4" : "IPv6"}`
        : "missing/empty"
    );

    console.log(
      "Forwarded IP header present:",
      Boolean(req.headers["x-forwarded-for"])
    );

    if (!ip || !net.isIP(ip)) {
      console.error("Invalid or missing visitor IP received by backend.");
      return "Location unavailable";
    }

    // Detect private/local IPv4 addresses.
    const isIPv4Private =
      /^10\./.test(ip) ||
      /^192\.168\./.test(ip) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ||
      /^127\./.test(ip);

    // Detect local/private IPv6 addresses.
    const isIPv6Private =
      ip === "::1" ||
      /^fc/i.test(ip) ||
      /^fd/i.test(ip) ||
      /^fe80:/i.test(ip);

    if (isIPv4Private || isIPv6Private) {
      console.error("Visitor IP is private/local; cannot geolocate.");
      return "Location unavailable";
    }

    const response = await axios.get(
      `https://ipapi.co/${encodeURIComponent(ip)}/json/`,
      {
        timeout: 15000,
        headers: {
          Accept: "application/json",
          "User-Agent": "UGDecoratorVisitorAnalytics/1.0"
        }
      }
    );

    const data = response.data;

    if (!data || data.error || data.reserved || data.bogon) {
      console.error(
        "ipapi returned an error or unusable result:",
        data
      );

      return "Location unavailable";
    }

    console.log("ipapi location result:", {
      city: data.city,
      region: data.region,
      country: data.country_name,
      country_code: data.country_code
    });

    const locationParts = [
      data.city,
      data.region,
      data.country_name
    ].filter(
      value => typeof value === "string" && value.trim()
    );

    if (locationParts.length === 0) {
      console.error("ipapi returned no usable location fields:", data);
      return "Location unavailable";
    }

    return locationParts.join(", ");

  } catch (error) {
    console.error("IP location lookup failed:", {
      message: error.message,
      status: error.response?.status,
      response: error.response?.data
    });

    return "Location unavailable";
  }
}

// --------------------------------------------------
// TELEGRAM NOTIFICATIONS
// --------------------------------------------------

async function sendTelegram(message) {
  if (!BOT_TOKEN || !CHAT_ID) {
    throw new Error("Telegram credentials are missing.");
  }

  const response = await axios.post(
    `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`,
    {
      chat_id: CHAT_ID,
      text: message
    },
    {
      timeout: 15000
    }
  );

  if (!response.data.ok) {
    throw new Error("Telegram notification failed.");
  }

  return response.data;
}

// --------------------------------------------------
// HELPERS
// --------------------------------------------------

function getVisitorId(value) {
  if (
    typeof value !== "string" ||
    !/^VIS-[a-zA-Z0-9-]+$/.test(value)
  ) {
    return null;
  }

  return value;
}

function getSessionId(value) {
  if (
    typeof value !== "string" ||
    !/^VIS-[a-zA-Z0-9-]+$/.test(value)
  ) {
    return null;
  }

  return value;
}

function safeText(value, fallback = "Not available") {
  if (typeof value !== "string" || !value.trim()) {
    return fallback;
  }

  return value.trim().slice(0, 300);
}

function formatDuration(seconds) {
  const total = Math.max(
    0,
    Math.floor(Number(seconds) || 0)
  );

  const minutes = Math.floor(total / 60);
  const remainingSeconds = total % 60;

  if (minutes === 0) {
    return `${remainingSeconds} seconds`;
  }

  return `${minutes} minutes ${remainingSeconds} seconds`;
}

function getLagosTime() {
  return new Date().toLocaleString("en-NG", {
    timeZone: "Africa/Lagos",
    dateStyle: "medium",
    timeStyle: "short"
  });
}

// --------------------------------------------------
// VISITOR ENTRY MESSAGE
// --------------------------------------------------

function createEntryMessage(session) {
  return [
    "🟢 WEBSITE VISITOR ARRIVED",
    "",
    `Visitor: ${session.visitorStatus}`,
    `Browser: ${session.browser}`,
    `Location: ${session.location}`,
    `Page: ${session.page}`,
    `Time: ${getLagosTime()}`
  ].join("\n");
}

// --------------------------------------------------
// VISITOR EXIT MESSAGE
// --------------------------------------------------

function createExitMessage(session, reason) {
  const sections = Array.isArray(session.sections)
    ? session.sections
    : [];

  const clicks = Array.isArray(session.clicks)
    ? session.clicks
    : [];

  const sectionLines = sections.length
    ? sections.map(item => {
        const name = safeText(
          item.section,
          "Unnamed section"
        );

        const duration = formatDuration(
          item.durationSeconds
        );

        return `• ${name}: ${duration}`;
      })
    : ["• No section activity recorded"];

  const clickLines = clicks.length
    ? clicks.map(item => {
        const label = safeText(
          item.label,
          "Unnamed click"
        );

        const target = safeText(item.target, "");

        return target
          ? `• ${label} (${target})`
          : `• ${label}`;
      })
    : ["• No clicks recorded"];

  return [
    "🔴 WEBSITE VISITOR LEFT",
    "",
    `Visitor: ${session.visitorStatus}`,
    `Browser: ${session.browser}`,
    `Location: ${session.location}`,
    "",
    `Time spent: ${formatDuration(session.durationSeconds)}`,
    "",
    "📍 SECTIONS VISITED",
    ...sectionLines,
    "",
    "🖱️ CLICK ACTIVITY",
    ...clickLines,
    "",
    `Exit reason: ${reason}`,
    `Time: ${getLagosTime()}`
  ].join("\n");
}

// --------------------------------------------------
// FINALIZE VISITOR SESSION
// --------------------------------------------------

async function finalizeSession(sessionId, reason) {
  const session = sessions.get(sessionId);

  if (!session || session.finalizing) {
    return;
  }

  session.finalizing = true;

  try {
    const message = createExitMessage(session, reason);

    await sendTelegram(message);

    console.log("Exit notification sent:", sessionId);

  } catch (error) {
    console.error(
      "Exit notification failed:",
      error.response?.data || error.message
    );

  } finally {
    sessions.delete(sessionId);
  }
}

// --------------------------------------------------
// HOME ROUTE
// --------------------------------------------------

app.get("/", (req, res) => {
  res.send("Telegram Visitor Tracking Backend is Running!");
});

// --------------------------------------------------
// VISITOR ENTRY
// --------------------------------------------------

app.post("/visitor-entry", async (req, res) => {
  try {
    const visitorId = getVisitorId(req.body.visitorId);
    const sessionId = getSessionId(req.body.sessionId);

    if (!visitorId || !sessionId) {
      return res.status(400).json({
        success: false,
        message: "Invalid visitor ID or session ID."
      });
    }

    // Prevent duplicate entry notifications.
    if (sessions.has(sessionId)) {
      return res.json({
        success: true,
        message: "Visitor session already exists."
      });
    }

    const visitorStatus = knownVisitors.has(visitorId)
      ? "RETURNING VISITOR"
      : "NEW VISITOR";

    knownVisitors.add(visitorId);
    saveVisitors();

    const browser = getBrowserName(req.body.browser);

    const page = safeText(req.body.page, "/");

    // Get approximate location from the visitor's IP.
    const location = await getVisitorLocation(req);

    const session = {
      visitorId,
      sessionId,
      visitorStatus,
      browser,
      location,
      page,
      startedAt: Date.now(),
      lastSeenAt: Date.now(),
      exitRequested: false,
      exitAt: null,
      finalizing: false,
      durationSeconds: 0,
      sections: [],
      clicks: []
    };

    sessions.set(sessionId, session);

    await sendTelegram(createEntryMessage(session));

    console.log("Visitor entry recorded:", sessionId);

    return res.json({
      success: true,
      visitorStatus,
      location,
      message: "Visitor entry recorded."
    });

  } catch (error) {
    console.error(
      "Visitor entry error:",
      error.response?.data || error.message
    );

    return res.status(500).json({
      success: false,
      message: "Could not record visitor entry."
    });
  }
});

// --------------------------------------------------
// VISITOR HEARTBEAT
// --------------------------------------------------

app.post("/visitor-heartbeat", (req, res) => {
  const sessionId = getSessionId(req.body.sessionId);

  if (!sessionId) {
    return res.status(400).json({
      success: false,
      message: "Invalid session ID."
    });
  }

  const session = sessions.get(sessionId);

  if (!session) {
    return res.status(404).json({
      success: false,
      message: "Session not found."
    });
  }

  session.lastSeenAt = Date.now();

  return res.json({
    success: true,
    message: "Heartbeat received."
  });
});

// --------------------------------------------------
// VISITOR EXIT
// --------------------------------------------------

app.post("/visitor-exit", (req, res) => {
  const sessionId = getSessionId(req.body.sessionId);

  if (!sessionId) {
    return res.status(400).json({
      success: false,
      message: "Invalid session ID."
    });
  }

  const session = sessions.get(sessionId);

  if (!session) {
    return res.status(404).json({
      success: false,
      message: "Session not found."
    });
  }

  if (session.exitRequested) {
    return res.json({
      success: true,
      message: "Exit report already received."
    });
  }

  session.durationSeconds = Math.max(
    0,
    Number(req.body.durationSeconds) ||
      Math.floor((Date.now() - session.startedAt) / 1000)
  );

  session.sections = Array.isArray(req.body.sections)
    ? req.body.sections.slice(0, 50).map(item => ({
        section: safeText(
          item.section,
          "Unnamed section"
        ),
        durationSeconds: Math.max(
          0,
          Number(item.durationSeconds) || 0
        )
      }))
    : [];

  session.clicks = Array.isArray(req.body.clicks)
    ? req.body.clicks.slice(0, 100).map(item => ({
        label: safeText(
          item.label,
          "Unnamed click"
        ),
        target: safeText(item.target, ""),
        time: safeText(item.time, "")
      }))
    : [];

  session.exitRequested = true;
  session.exitAt = Date.now();
  session.lastSeenAt = Date.now();

  console.log("Visitor exit received:", sessionId);

  return res.json({
    success: true,
    message: "Exit report received."
  });
});

// --------------------------------------------------
// AUTOMATIC SESSION MONITOR
// --------------------------------------------------

setInterval(() => {
  const now = Date.now();

  for (const [sessionId, session] of sessions.entries()) {
    // Give the browser time to finish sending its exit report.
    if (
      session.exitRequested &&
      session.exitAt &&
      now - session.exitAt >= EXIT_WAIT_TIME
    ) {
      finalizeSession(
        sessionId,
        "Visitor left website"
      );

      continue;
    }

    // Detect visitors who disappear without sending an exit report.
    if (
      !session.exitRequested &&
      now - session.lastSeenAt >= HEARTBEAT_TIMEOUT
    ) {
      finalizeSession(
        sessionId,
        "Connection lost or browser closed"
      );
    }
  }
}, 15000);

// --------------------------------------------------
// SERVER
// --------------------------------------------------

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});