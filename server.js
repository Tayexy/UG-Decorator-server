
require("dotenv").config();

const express = require("express");
const cors = require("cors");
const fs = require("fs");
const path = require("path");

const app = express();

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const PORT = process.env.PORT || 3000;

app.use(cors());

app.use(express.json({ limit: "32kb" }));
app.use(express.text({
  type: "text/plain",
  limit: "32kb"
}));

// Parse JSON sent through navigator.sendBeacon()
app.use((req, res, next) => {
  if (typeof req.body === "string") {
    try {
      req.body = JSON.parse(req.body);
    } catch {
      return res.status(400).json({
        success: false,
        message: "Invalid JSON data."
      });
    }
  }

  next();
});

// Active visitor sessions
const sessions = new Map();

// Persistent visitor history
const VISITORS_FILE = path.join(__dirname, "visitors.json");

let knownVisitors = new Set();

try {
  if (fs.existsSync(VISITORS_FILE)) {
    const saved = JSON.parse(
      fs.readFileSync(VISITORS_FILE, "utf8")
    );

    knownVisitors = new Set(saved);
  }
} catch (error) {
  console.error("Could not load visitor history:", error.message);
}

function saveVisitors() {
  try {
    fs.writeFileSync(
      VISITORS_FILE,
      JSON.stringify([...knownVisitors], null, 2)
    );
  } catch (error) {
    console.error("Could not save visitor history:", error.message);
  }
}

// Send Telegram notification
async function sendTelegram(message) {
  if (!BOT_TOKEN || !CHAT_ID) {
    throw new Error("Telegram credentials are missing.");
  }

  const response = await fetch(
    `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        chat_id: CHAT_ID,
        text: message
      })
    }
  );

  const result = await response.json();

  if (!response.ok || !result.ok) {
    throw new Error("Telegram notification failed.");
  }

  return result;
}

// Clean notification text
function safeText(value, maxLength = 150) {
  return String(value || "Unknown")
    .replace(/[\r\n]+/g, " ")
    .slice(0, maxLength);
}

// Detect browser name
function getBrowserName(userAgent) {
  const ua = String(userAgent || "").toLowerCase();

  if (
    ua.includes("edg/") ||
    ua.includes("edga/") ||
    ua.includes("edgios/")
  ) return "Edge";

  if (ua.includes("opr/") || ua.includes("opera")) {
    return "Opera";
  }

  if (
    ua.includes("firefox/") ||
    ua.includes("fxios/")
  ) return "Firefox";

  if (
    ua.includes("chrome/") ||
    ua.includes("crios/")
  ) return "Chrome";

  if (ua.includes("safari/")) return "Safari";

  return "Unknown";
}

// Validate visitor ID
function getVisitorId(req) {
  const id = safeText(req.body?.visitorId, 100);

  return /^VIS-[a-zA-Z0-9-]+$/.test(id) ? id : null;
}

// Validate session ID
function getSessionId(req) {
  const id = safeText(req.body?.sessionId, 100);

  return /^VIS-[a-zA-Z0-9-]+$/.test(id) ? id : null;
}

// GPS location cache
const locationCache = new Map();
let lastGeocodeRequest = 0;

// Convert GPS coordinates into state and country
async function getGPSLocation(coordinates) {
  if (
    !coordinates ||
    !Number.isFinite(Number(coordinates.latitude)) ||
    !Number.isFinite(Number(coordinates.longitude))
  ) {
    return {
      state: "Not available",
      country: "Not available"
    };
  }

  const latitude = Number(coordinates.latitude);
  const longitude = Number(coordinates.longitude);

  if (
    latitude < -90 || latitude > 90 ||
    longitude < -180 || longitude > 180
  ) {
    return {
      state: "Not available",
      country: "Not available"
    };
  }

  const cacheKey =
    `${latitude.toFixed(2)},${longitude.toFixed(2)}`;

  if (locationCache.has(cacheKey)) {
    return locationCache.get(cacheKey);
  }

  try {
    // Respect the public service's request rate.
    const wait = Math.max(
      0,
      1100 - (Date.now() - lastGeocodeRequest)
    );

    if (wait > 0) {
      await new Promise(resolve => setTimeout(resolve, wait));
    }

    lastGeocodeRequest = Date.now();

    const url = new URL(
      "https://nominatim.openstreetmap.org/reverse"
    );

    url.searchParams.set("format", "jsonv2");
    url.searchParams.set("lat", String(latitude));
    url.searchParams.set("lon", String(longitude));
    url.searchParams.set("zoom", "10");
    url.searchParams.set("addressdetails", "1");

    const response = await fetch(url, {
      headers: {
        "User-Agent": "WebsiteVisitorTracking/1.0"
      },
      signal: AbortSignal.timeout(10000)
    });

    if (!response.ok) {
      throw new Error("GPS location lookup failed.");
    }

    const data = await response.json();
    const address = data.address || {};

    const location = {
      state:
        address.state ||
        address.region ||
        address.state_district ||
        "Not available",

      country: address.country || "Not available"
    };

    locationCache.set(cacheKey, location);

    return location;
  } catch (error) {
    console.error("GPS location error:", error.message);

    return {
      state: "Not available",
      country: "Not available"
    };
  }
}

// Home route
app.get("/", (req, res) => {
  res.send("Telegram Visitor Tracking Backend is Running!");
});

// 1. Visitor enters the website
app.post("/visitor-entry", async (req, res) => {
  try {
    const visitorId = getVisitorId(req);
    const sessionId = getSessionId(req);

    if (!visitorId || !sessionId) {
      return res.status(400).json({
        success: false,
        message: "Invalid visitor or session ID."
      });
    }

    // Prevent duplicate entry notifications for the same active session.
    const existing = sessions.get(sessionId);

    if (existing) {
      existing.lastSeenAt = Date.now();
      existing.exitRequested = false;
      existing.exitAt = null;

      return res.json({
        success: true,
        message: "Existing session continued."
      });
    }

    // Determine whether this browser has visited before.
    const visitorStatus = knownVisitors.has(visitorId)
      ? "RETURNING VISITOR"
      : "NEW VISITOR";

    // Save the visitor immediately to avoid duplicate
    // NEW VISITOR classifications from simultaneous requests.
    knownVisitors.add(visitorId);
    saveVisitors();

    const session = {
      sessionId,
      visitorStatus,
      startedAt: Date.now(),
      lastSeenAt: Date.now(),
      exitRequested: false,
      exitAt: null,
      finalized: false,
      location: {
        state: "Not available",
        country: "Not available"
      },
      browser: getBrowserName(req.body.browser),
      sections: [],
      clicks: []
    };

    sessions.set(sessionId, session);

    // Resolve location from GPS coordinates, not IP.
    session.location = await getGPSLocation(req.body.location);

    const message = `
${visitorStatus === "NEW VISITOR" ? "🟢" : "🔵"} ${visitorStatus}

🌐 Browser: ${session.browser}
📍 State: ${session.location.state}
🌍 Country: ${session.location.country}

🕒 Entry time: ${new Date().toLocaleString("en-GB", {
      timeZone: "Africa/Lagos"
    })}
`;

    await sendTelegram(message);

    console.log(`${visitorStatus}: session recorded`);

    res.json({
      success: true,
      visitorStatus,
      message: "Visitor entry recorded."
    });

  } catch (error) {
    console.error("Visitor entry error:", error);

    res.status(500).json({
      success: false,
      message: "Could not record visitor entry."
    });
  }
});

// 2. Visitor heartbeat
app.post("/visitor-heartbeat", (req, res) => {
  const sessionId = getSessionId(req);
  const session = sessionId && sessions.get(sessionId);

  if (!session || session.finalized) {
    return res.status(404).json({
      success: false,
      message: "Session not found."
    });
  }

  session.lastSeenAt = Date.now();
  session.exitRequested = false;
  session.exitAt = null;

  res.json({ success: true });
});

// 3. Visitor exit activity
app.post("/visitor-exit", (req, res) => {
  const sessionId = getSessionId(req);
  const session = sessionId && sessions.get(sessionId);

  if (!session || session.finalized) {
    return res.status(404).json({
      success: false,
      message: "Session not found."
    });
  }

  session.sections = Array.isArray(req.body.sections)
    ? req.body.sections.slice(0, 50).map(item => ({
        section: safeText(item.section, 100),
        durationSeconds: Math.max(
          0,
          Math.min(Number(item.durationSeconds) || 0, 86400)
        )
      }))
    : [];

  session.clicks = Array.isArray(req.body.clicks)
    ? req.body.clicks.slice(0, 100).map(item => ({
        label: safeText(item.label, 100),
        target: safeText(item.target, 150),
        time: safeText(item.time, 50)
      }))
    : [];

  session.exitRequested = true;
  session.exitAt = Date.now();
  session.lastSeenAt = Date.now();

  res.json({
    success: true,
    message: "Exit report received."
  });
});

// Send visitor's final report
async function finalizeSession(sessionId, reason) {
  const session = sessions.get(sessionId);

  if (!session || session.finalized) return;

  session.finalized = true;

  const duration = Math.max(
    0,
    Math.round((Date.now() - session.startedAt) / 1000)
  );

  const minutes = Math.floor(duration / 60);
  const seconds = duration % 60;

  const sectionReport = session.sections.length
    ? session.sections.map(item =>
        `• ${item.section}: ${item.durationSeconds}s`
      ).join("\n")
    : "No section details received.";

  const clickReport = session.clicks.length
    ? session.clicks.slice(0, 15).map((item, index) =>
        `${index + 1}. ${item.label} (${item.target})`
      ).join("\n")
    : "No click details received.";

  const message = `
🔴 VISITOR SESSION SUMMARY

👤 Visitor: ${session.visitorStatus}
🌐 Browser: ${session.browser}
📍 State: ${session.location.state}
🌍 Country: ${session.location.country}

⏱ Total time: ${minutes}m ${seconds}s

📄 SECTION ACTIVITY
${sectionReport}

🖱 CLICK ACTIVITY
${clickReport}

🚪 Exit reason: ${reason}

🕒 Exit time: ${new Date().toLocaleString("en-GB", {
    timeZone: "Africa/Lagos"
  })}
`;

  try {
    await sendTelegram(message);
    console.log("Visitor summary sent.");
  } catch (error) {
    console.error("Summary notification failed:", error);
  } finally {
    sessions.delete(sessionId);
  }
}

// Automatic exit detection
setInterval(() => {
  const now = Date.now();

  for (const [sessionId, session] of sessions.entries()) {
    if (
      session.exitRequested &&
      session.exitAt &&
      now - session.exitAt >= 20000
    ) {
      finalizeSession(sessionId, "Visitor left website");
    } else if (
      now - session.lastSeenAt >= 75000
    ) {
      finalizeSession(
        sessionId,
        "Visitor became inactive or disconnected"
      );
    }
  }
}, 15000);

// Start server
app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});
