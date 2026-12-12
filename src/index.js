import "dotenv/config";
import http from "node:http";
import pino from "pino";
import qrcode from "qrcode-terminal";
import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState
} from "@whiskeysockets/baileys";
import { config } from "./config.js";
import { downloadTikTok } from "./tiktok.js";

const logger = pino({ level: process.env.LOG_LEVEL || "info" });
let socket;
let reconnectTimer;
let reconnectDelay = 2000;
let shuttingDown = false;
let whatsappState = "connecting";

const server = http.createServer((request, response) => {
  if (request.url === "/health" || request.url === "/") {
    response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    response.end(JSON.stringify({
      name: config.botName,
      status: "running",
      whatsapp: whatsappState
    }));
    return;
  }

  response.writeHead(404, { "content-type": "application/json" });
  response.end(JSON.stringify({ error: "not_found" }));
});

server.listen(config.port, "0.0.0.0", () => {
  logger.info({ port: config.port }, "MEDHAN-MD health server is listening");
});

function unwrapMessage(message) {
  let current = message;
  while (current?.ephemeralMessage?.message || current?.viewOnceMessage?.message) {
    current = current.ephemeralMessage?.message || current.viewOnceMessage?.message;
  }
  return current;
}

function getText(message) {
  const content = unwrapMessage(message);
  return (
    content?.conversation ||
    content?.extendedTextMessage?.text ||
    content?.imageMessage?.caption ||
    content?.videoMessage?.caption ||
    content?.documentMessage?.caption ||
    ""
  ).trim();
}

async function handleStatus(sock, message) {
  if (!config.autoStatusSeen) return false;
  if (message.key?.remoteJid !== "status@broadcast") return false;
  if (message.key?.fromMe || !message.key?.id) return true;

  try {
    await sock.readMessages([message.key]);
    logger.debug("Viewed a status update");
  } catch (error) {
    logger.warn({ error: error.message }, "Could not mark status as viewed");
  }
  return true;
}

async function handleCommand(sock, message, text) {
  const jid = message.key.remoteJid;
  const sender = message.key.participant || jid;
  const command = text.slice(config.prefix.length).trim();
  const parts = command.split(/\s+/);
  const name = (parts.shift() || "").toLowerCase();

  if (name === "menu" || name === "help") {
    const helpText = "*" + config.botName + "*\n\n" +
      config.prefix + "tt <TikTok URL> — download a public TikTok video\n" +
      config.prefix + "menu — show this menu\n\n" +
      "Automatic status viewing: " + (config.autoStatusSeen ? "enabled" : "disabled");
    await sock.sendMessage(jid, { text: helpText }, { quoted: message });
    return;
  }

  if (name !== "tt" && name !== "tiktok") return;

  const url = parts[0];
  if (!url) {
    await sock.sendMessage(jid, {
      text: "Send a public TikTok link like: " + config.prefix +
        "tt https://www.tiktok.com/@user/video/..."
    }, { quoted: message });
    return;
  }

  await sock.sendMessage(jid, {
    text: "Downloading the public TikTok video…"
  }, { quoted: message });

  try {
    const result = await downloadTikTok(url, config.maxVideoBytes);
    await sock.sendMessage(jid, {
      video: result.video,
      mimetype: "video/mp4",
      fileName: "medhan-tiktok.mp4",
      caption: result.title
    }, { quoted: message });
    logger.info({ sender, bytes: result.video.length }, "TikTok video sent");
  } catch (error) {
    logger.warn({ error: error.message }, "TikTok download failed");
    await sock.sendMessage(jid, {
      text: "Download failed: " + error.message + "\nTry another public video link later."
    }, { quoted: message });
  }
}

function scheduleReconnect() {
  if (shuttingDown || reconnectTimer) return;
  const delay = reconnectDelay + Math.floor(Math.random() * 1000);
  logger.warn({ delay }, "WhatsApp reconnect scheduled");
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = undefined;
    whatsappState = "connecting";
    try {
      await connectWhatsApp();
    } catch (error) {
      logger.error({ error }, "Reconnect attempt failed");
      scheduleReconnect();
    }
  }, delay);
  reconnectDelay = Math.min(reconnectDelay * 2, 60000);
}

async function connectWhatsApp() {
  if (shuttingDown) return;

  const auth = await useMultiFileAuthState(config.authDirectory);
  const sock = makeWASocket({
    auth: auth.state,
    logger: logger.child({ component: "baileys" }),
    markOnlineOnConnect: true,
    syncFullHistory: false,
    generateHighQualityLinkPreview: false
  });

  socket = sock;
  sock.ev.on("creds.update", auth.saveCreds);

  sock.ev.on("connection.update", ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      whatsappState = "awaiting_qr";
      logger.info("Scan this QR using WhatsApp > Linked devices > Link a device");
      qrcode.generate(qr, { small: true });
    }

    if (connection === "open") {
      whatsappState = "connected";
      reconnectDelay = 2000;
      logger.info("WhatsApp connected");
    }

    if (connection === "close") {
      whatsappState = "disconnected";
      if (socket === sock) socket = undefined;
      const statusCode = lastDisconnect?.error?.output?.statusCode;

      if (statusCode === DisconnectReason.loggedOut) {
        logger.error("WhatsApp session logged out. Remove the auth folder and link the device again.");
        return;
      }

      if (!shuttingDown) scheduleReconnect();
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;

    for (const message of messages) {
      if (!message || !message.key?.remoteJid) continue;
      if (await handleStatus(sock, message)) continue;
      if (!message.message || message.key.fromMe) continue;

      const text = getText(message.message);
      if (!text.startsWith(config.prefix)) continue;

      try {
        await handleCommand(sock, message, text);
      } catch (error) {
        logger.error({ error }, "Message handler failed");
      }
    }
  });
}

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, "Shutting down MEDHAN-MD");
  if (reconnectTimer) clearTimeout(reconnectTimer);

  try {
    socket?.end(new Error("Process is shutting down"));
  } catch (error) {
    logger.warn({ error: error.message }, "Error while closing WhatsApp socket");
  }

  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}

process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));
process.on("unhandledRejection", (error) => logger.error({ error }, "Unhandled promise rejection"));
process.on("uncaughtException", (error) => {
  logger.fatal({ error }, "Uncaught exception");
  process.exit(1);
});

connectWhatsApp().catch((error) => {
  logger.fatal({ error }, "Initial WhatsApp connection failed");
  process.exit(1);
});
