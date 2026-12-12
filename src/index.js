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
import { createSessionBackup } from "./session-backup.js";

const logger = pino({ level: process.env.LOG_LEVEL || "info" });
const sessionBackup = createSessionBackup({ directory: config.authDirectory, logger });

const botSentMessageIds = new Set();

async function sendBotMessage(sock, jid, content, options) {
  const sent = await sock.sendMessage(jid, content, options);
  if (sent?.key?.id) {
    botSentMessageIds.add(sent.key.id);
    if (botSentMessageIds.size > 500) {
      botSentMessageIds.delete(botSentMessageIds.values().next().value);
    }
  }
  return sent;
}

const chatHistory = new Map();
const MAX_HISTORY_MESSAGES = 12;

async function generateAIReply(jid, userText) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return "AI is not configured yet. The bot owner needs to add GEMINI_API_KEY in the hosting environment.";
  }

  const history = chatHistory.get(jid) || [];
  const contents = [...history, { role: "user", parts: [{ text: userText }] }];
  const model = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";

  const response = await fetch(
    "https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": apiKey
      },
      body: JSON.stringify({
        systemInstruction: {
          parts: [{
            text: "You are MEDHAN-MD, a helpful, friendly WhatsApp assistant. Reply naturally and clearly. Match the user's language when possible. Keep answers suitable for a general audience."
          }]
        },
        contents,
        generationConfig: { temperature: 0.7, maxOutputTokens: 700 }
      }),
      signal: AbortSignal.timeout(30000)
    }
  );

  const data = await response.json();
  if (!response.ok) {
    throw new Error("Gemini API HTTP " + response.status + " (" + (data?.error?.status || "UNKNOWN") + "): " + (data?.error?.message || "Request failed"));
  }

  const reply = (data?.candidates?.[0]?.content?.parts || [])
    .map(part => part.text || "")
    .join("")
    .trim();
  if (!reply) throw new Error("AI returned an empty response");

  chatHistory.set(jid, [
    ...contents,
    { role: "model", parts: [{ text: reply }] }
  ].slice(-MAX_HISTORY_MESSAGES));

  if (chatHistory.size > 200) {
    chatHistory.delete(chatHistory.keys().next().value);
  }
  return reply;
}

let socket;
let reconnectTimer;
let reconnectDelay = 2000;
let shuttingDown = false;
let whatsappState = "connecting";
let backupInterval;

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
    const helpText = "*" + config.botName + "*\\n\\n" +
      "AI chat — send any normal message\\n" +
      config.prefix + "tt <TikTok URL> — download a public TikTok video\\n" +
      config.prefix + "reset — clear this chat's AI memory\\n" +
      config.prefix + "menu — show this menu\\n\\n" +
      "Automatic status viewing: " + (config.autoStatusSeen ? "enabled" : "disabled");
    await sendBotMessage(sock, jid, { text: helpText }, { quoted: message });
    return;
  }

  if (name === "reset") {
    chatHistory.delete(jid);
    await sendBotMessage(sock, jid, {
      text: "This chat's AI memory has been cleared."
    }, { quoted: message });
    return;
  }

  if (name !== "tt" && name !== "tiktok") {
    await sendBotMessage(sock, jid, {
      text: "Unknown command. Send " + config.prefix + "menu to see available commands."
    }, { quoted: message });
    return;
  }

  const url = parts[0];
  if (!url) {
    await sendBotMessage(sock, jid, {
      text: "Send a public TikTok link like: " + config.prefix +
        "tt https://www.tiktok.com/@user/video/..."
    }, { quoted: message });
    return;
  }

  await sendBotMessage(sock, jid, {
    text: "Downloading the public TikTok video…"
  }, { quoted: message });

  try {
    const result = await downloadTikTok(url, config.maxVideoBytes);
    await sendBotMessage(sock, jid, {
      video: result.video,
      mimetype: "video/mp4",
      fileName: "medhan-tiktok.mp4",
      caption: result.title
    }, { quoted: message });
    logger.info({ sender, bytes: result.video.length }, "TikTok video sent");
  } catch (error) {
    logger.warn({ error: error.message }, "TikTok download failed");
    await sendBotMessage(sock, jid, {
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

  if (sessionBackup.enabled) {
    await sessionBackup.restore();
    if (!backupInterval) {
      backupInterval = setInterval(() => {
        sessionBackup.backup().catch(() => {});
      }, 15000);
      backupInterval.unref();
    }
  }

  const auth = await useMultiFileAuthState(config.authDirectory);
  const sock = makeWASocket({
    auth: auth.state,
    logger: logger.child({ component: "baileys" }),
    markOnlineOnConnect: true,
    syncFullHistory: false,
    generateHighQualityLinkPreview: false
  });

  socket = sock;
  sock.ev.on("creds.update", async () => {
    try {
      await auth.saveCreds();
      if (sessionBackup.enabled) sessionBackup.backup().catch(() => {});
    } catch (error) {
      logger.error({ error: error.message }, "Could not save WhatsApp credentials");
    }
  });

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
      if (!message.message) continue;
      // Process messages sent from the linked account too, but never answer
      // messages that this bot instance has just sent itself.
      if (message.key.fromMe && botSentMessageIds.has(message.key.id)) continue;

      const text = getText(message.message);
      if (!text) continue;

      try {
        if (text.startsWith(config.prefix)) {
          await handleCommand(sock, message, text);
          continue;
        }

        const jid = message.key.remoteJid;
        const reply = await generateAIReply(jid, text);
        await sendBotMessage(sock, jid, { text: reply }, { quoted: message });
      } catch (error) {
        logger.error({ error: error.message, name: error.name }, "Message handler failed");
        await sendBotMessage(sock, message.key.remoteJid, {
          text: "Sorry, I couldn't generate a reply right now. Please try again in a moment."
        }, { quoted: message }).catch(() => {});
      }
    }
  });
}

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, "Shutting down MEDHAN-MD");
  if (reconnectTimer) clearTimeout(reconnectTimer);
  if (backupInterval) clearInterval(backupInterval);

  try {
    if (sessionBackup.enabled) await sessionBackup.backup();
    socket?.end(new Error("Process is shutting down"));
  } catch (error) {
    logger.warn({ error: error.message }, "Error while closing WhatsApp socket");
  }

  await sessionBackup.close().catch((error) => logger.warn({ error: error.message }, "Could not close session backup client"));
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 10000).unref();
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
