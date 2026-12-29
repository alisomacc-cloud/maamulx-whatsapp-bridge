import express from "express";
import cors from "cors";
import QRCode from "qrcode";
import pino from "pino";
import fs from "fs";
import path from "path";
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
  delay,
} from "baileys";

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 4000;
const AUTH_BASE_DIR = path.resolve("./auth_sessions");

if (!fs.existsSync(AUTH_BASE_DIR)) {
  fs.mkdirSync(AUTH_BASE_DIR, { recursive: true });
}

const sessions = new Map();

function sanitizeSessionKey(rawKey = "default_school") {
  const cleaned = String(rawKey || "default_school")
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .slice(0, 120);
  return cleaned || "default_school";
}

function getAuthDir(sessionKey) {
  const safeKey = sanitizeSessionKey(sessionKey);
  const resolved = path.resolve(AUTH_BASE_DIR, safeKey);
  if (!resolved.startsWith(AUTH_BASE_DIR + path.sep)) {
    throw new Error("Invalid session identifier.");
  }
  return resolved;
}

function resolveSessionKey(bodyOrQuery = {}) {
  const raw =
    bodyOrQuery.sessionKey ||
    bodyOrQuery.sessionId ||
    bodyOrQuery.schoolId ||
    "default_school";
  return sanitizeSessionKey(raw);
}

function getSession(sessionKey) {
  return sessions.get(sessionKey) || null;
}

function getBrowserTag(sessionKey) {
  if (sessionKey.startsWith("superadmin")) return ["MaamulX SuperAdmin", "Chrome", "1.0.0"];
  if (sessionKey.startsWith("agent")) return ["MaamulX Agents", "Chrome", "1.0.0"];
  return ["MaamulX School", "Chrome", "1.0.0"];
}

async function initSession(rawSessionKey = "default_school") {
  const sessionKey = sanitizeSessionKey(rawSessionKey);
  const existing = sessions.get(sessionKey);

  if (existing && (existing.sock || existing.starting)) {
    return existing;
  }

  const sessionState = {
    sessionKey,
    sock: null,
    qrDataUrl: "",
    pairingCode: "",
    connected: false,
    starting: true,
    lastError: "",
    userJid: "",
  };
  sessions.set(sessionKey, sessionState);

  try {
    const authDir = getAuthDir(sessionKey);
    fs.mkdirSync(authDir, { recursive: true });

    const { state, saveCreds } = await useMultiFileAuthState(authDir);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
      version,
      auth: state,
      logger: pino({ level: "silent" }),
      printQRInTerminal: false,
      browser: getBrowserTag(sessionKey),
    });

    sessionState.sock = sock;
    sessionState.starting = false;

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        try {
          sessionState.qrDataUrl = await QRCode.toDataURL(qr, {
            margin: 1,
            width: 260,
          });
        } catch (err) {
          console.error(`[WhatsApp:${sessionKey}] QR render error:`, err);
        }
      }

      if (connection === "open") {
        sessionState.connected = true;
        sessionState.qrDataUrl = "";
        sessionState.pairingCode = "";
        sessionState.lastError = "";
        sessionState.userJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : "";
        console.log(`[WhatsApp:${sessionKey}] Connected (${sessionState.userJid})`);
      } else if (connection === "close") {
        sessionState.connected = false;
        sessionState.userJid = "";

        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

        if (statusCode === DisconnectReason.loggedOut) {
          fs.rmSync(authDir, { recursive: true, force: true });
          sessionState.qrDataUrl = "";
          sessionState.pairingCode = "";
        }

        sessionState.sock = null;
        sessions.delete(sessionKey);

        if (shouldReconnect) {
          setTimeout(() => {
            initSession(sessionKey).catch((err) =>
              console.error(`[WhatsApp:${sessionKey}] Reconnect error:`, err)
            );
          }, 2500);
        }
      }
    });

    return sessionState;
  } catch (err) {
    sessionState.starting = false;
    sessionState.sock = null;
    sessionState.lastError = err?.message || "Failed to initialize WhatsApp socket";
    return sessionState;
  }
}

// Auto-restore existing sessions on startup
for (const entry of fs.readdirSync(AUTH_BASE_DIR)) {
  const fullPath = path.join(AUTH_BASE_DIR, entry);
  if (fs.statSync(fullPath).isDirectory()) {
    initSession(entry).catch((err) =>
      console.error(`[WhatsApp:${entry}] Restore error:`, err)
    );
  }
}

app.get("/api/whatsapp/sessions", (_req, res) => {
  const list = Array.from(sessions.values()).map((s) => ({
    sessionKey: s.sessionKey,
    connected: s.connected,
    starting: s.starting,
    userJid: s.userJid,
    hasQr: Boolean(s.qrDataUrl),
    lastError: s.lastError,
  }));
  return res.json({ ok: true, sessions: list });
});

app.get("/api/whatsapp/status", async (req, res) => {
  try {
    const sessionKey = resolveSessionKey(req.query);
    let session = getSession(sessionKey);

    if (!session) {
      session = await initSession(sessionKey);
    }

    return res.json({
      sessionKey,
      connected: Boolean(session.connected),
      qr: session.connected ? "" : session.qrDataUrl || "",
      pairingCode: session.connected ? "" : session.pairingCode || "",
      userJid: session.userJid || "",
      error: session.lastError || "",
    });
  } catch (err) {
    return res.status(500).json({ error: err?.message || "Failed to fetch status." });
  }
});

app.post("/api/whatsapp/pair-phone", async (req, res) => {
  try {
    const sessionKey = resolveSessionKey(req.body);
    const cleanPhone = String(req.body.phone || "").replace(/\D/g, "");

    if (!cleanPhone) {
      return res
        .status(400)
        .json({ error: "Valid phone number with country code is required." });
    }

    const session = await initSession(sessionKey);
    if (!session.sock) {
      return res
        .status(503)
        .json({ error: "WhatsApp socket not ready yet. Try again in 2 seconds." });
    }

    const code = await session.sock.requestPairingCode(cleanPhone);
    const formatted = code?.match(/.{1,4}/g)?.join("-") || code;
    session.pairingCode = formatted;

    return res.json({ sessionKey, pairingCode: formatted });
  } catch (err) {
    return res
      .status(500)
      .json({ error: err?.message || "Failed to generate pairing code." });
  }
});

app.post("/api/whatsapp/send-bulk", async (req, res) => {
  try {
    const sessionKey = resolveSessionKey(req.body);
    const messages = Array.isArray(req.body.messages) ? req.body.messages : [];

    let session = getSession(sessionKey);
    if (!session) {
      session = await initSession(sessionKey);
    }

    if (!session.sock || !session.connected) {
      return res.status(409).json({
        sessionKey,
        error: `WhatsApp session (${sessionKey}) is not linked or still connecting. Open Setup WhatsApp for this account.`,
      });
    }

    const ownJid = session.sock.user?.id ? jidNormalizedUser(session.sock.user.id) : "";
    const ownDigits = ownJid.split("@")[0];

    const results = [];
    for (const item of messages) {
      const digits = String(item.phone || "").replace(/\D/g, "");
      if (!digits || !item.text) continue;

      try {
        let targetJid = `${digits}@s.whatsapp.net`;

        if (ownDigits && digits === ownDigits) {
          targetJid = ownJid;
        } else {
          const [waCheck] = await session.sock.onWhatsApp(digits);
          if (!waCheck || !waCheck.exists) {
            results.push({
              phone: digits,
              sent: false,
              error: "Number not on WhatsApp",
            });
            continue;
          }
          targetJid = waCheck.jid;
        }

        await session.sock.sendMessage(targetJid, { text: String(item.text) });
        console.log(`[WhatsApp:${sessionKey}] Sent to ${targetJid}`);
        results.push({ phone: digits, sent: true });
      } catch (err) {
        console.error(`[WhatsApp:${sessionKey}] Failed sending to ${digits}:`, err);
        results.push({
          phone: digits,
          sent: false,
          error: err?.message || "Send error",
        });
      }

      await delay(800);
    }

    return res.json({ ok: true, sessionKey, results });
  } catch (err) {
    return res
      .status(500)
      .json({ error: err?.message || "Failed to send WhatsApp messages." });
  }
});

app.post("/api/whatsapp/logout", async (req, res) => {
  try {
    const sessionKey = resolveSessionKey(req.body);
    const session = getSession(sessionKey);

    if (session?.sock) {
      try {
        await session.sock.logout();
      } catch {
        // Ignore socket logout errors if already closed
      }
    }

    const authDir = getAuthDir(sessionKey);
    fs.rmSync(authDir, { recursive: true, force: true });
    sessions.delete(sessionKey);

    return res.json({ ok: true, sessionKey });
  } catch (err) {
    return res.status(500).json({ error: err?.message || "Logout failed." });
  }
});

app.listen(PORT, () => {
  console.log(`MaamulX WhatsApp Bridge running on http://localhost:${PORT}`);
});