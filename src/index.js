import "dotenv/config";
import http from "node:http";
import pino from "pino";
import qrcode from "qrcode-terminal";
import sharp from "sharp";
import makeWASocket, {
  DisconnectReason,
  downloadMediaMessage,
  useMultiFileAuthState
} from "@whiskeysockets/baileys";
import { config } from "./config.js";
import { downloadTikTok } from "./tiktok.js";
import { createSessionBackup } from "./session-backup.js";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { sendInteractiveMessage } = require("baileys_helper");

const logger = pino({ level: process.env.LOG_LEVEL || "info" });
const sessionBackup = createSessionBackup({ directory: config.authDirectory, logger });
const botSentMessageIds = new Set();
const chatHistory = new Map();
const MAX_HISTORY_MESSAGES = 12;

async function sendBotMessage(sock, jid, content, options) {
  const sent = await sock.sendMessage(jid, content, options);
  if (sent?.key?.id) {
    botSentMessageIds.add(sent.key.id);
    if (botSentMessageIds.size > 500) botSentMessageIds.delete(botSentMessageIds.values().next().value);
  }
  return sent;
}

async function callGemini(jid, userText, { remember = true } = {}) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error("AI is not configured. Add GEMINI_API_KEY in Render environment variables.");
  const history = remember ? (chatHistory.get(jid) || []) : [];
  const contents = [...history, { role: "user", parts: [{ text: userText }] }];
  const model = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
  const response = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent", {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: "You are MEDHAN-MD, a helpful WhatsApp assistant. Reply naturally, clearly, and match the user's language. Keep answers suitable for a general audience." }] },
      contents,
      generationConfig: { temperature: 0.7, maxOutputTokens: 700 }
    }),
    signal: AbortSignal.timeout(30000)
  });
  const data = await response.json();
  if (!response.ok) throw new Error("Gemini API HTTP " + response.status + ": " + (data?.error?.message || "Request failed"));
  const reply = (data?.candidates?.[0]?.content?.parts || []).map(part => part.text || "").join("").trim();
  if (!reply) throw new Error("AI returned an empty response");
  if (remember) {
    chatHistory.set(jid, [...contents, { role: "model", parts: [{ text: reply }] }].slice(-MAX_HISTORY_MESSAGES));
    if (chatHistory.size > 200) chatHistory.delete(chatHistory.keys().next().value);
  }
  return reply;
}

let socket;
let reconnectTimer;
let reconnectDelay = 2000;
let shuttingDown = false;
let whatsappState = "connecting";
let backupInterval;
const startedAt = Date.now();

const server = http.createServer((request, response) => {
  if (request.url === "/health" || request.url === "/") {
    response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    response.end(JSON.stringify({ name: config.botName, status: "running", whatsapp: whatsappState }));
    return;
  }
  response.writeHead(404, { "content-type": "application/json" });
  response.end(JSON.stringify({ error: "not_found" }));
});
server.listen(config.port, "0.0.0.0", () => logger.info({ port: config.port }, "MEDHAN-MD health server is listening"));

function unwrapMessage(message) {
  let current = message;
  while (current?.ephemeralMessage?.message || current?.viewOnceMessage?.message || current?.viewOnceMessageV2?.message) {
    current = current.ephemeralMessage?.message || current.viewOnceMessage?.message || current.viewOnceMessageV2?.message;
  }
  return current;
}

function getText(message) {
  const content = unwrapMessage(message);
  let nativeFlowId = "";
  const paramsJson = content?.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson;
  if (paramsJson) {
    try {
      const params = JSON.parse(paramsJson);
      nativeFlowId = params.id || params.selectedId || params.selectedRowId || params.row_id || "";
    } catch {
      logger.warn("Could not parse interactive button response");
    }
  }
  return (
    content?.conversation ||
    content?.extendedTextMessage?.text ||
    content?.imageMessage?.caption ||
    content?.videoMessage?.caption ||
    content?.documentMessage?.caption ||
    content?.buttonsResponseMessage?.selectedButtonId ||
    content?.templateButtonReplyMessage?.selectedId ||
    content?.listResponseMessage?.singleSelectReply?.selectedRowId ||
    nativeFlowId ||
    ""
  ).trim();
}

function menuMessage() {
  return {
    text: "MEDHAN-MD  |  SMART WHATSAPP ASSISTANT\n\nTap OPEN MENU below to browse all features.",
    footer: "Fast • Simple • Intelligent",
    interactiveButtons: [
      {
        name: "single_select",
        buttonParamsJson: JSON.stringify({
          title: "MEDHAN-MD MENU",
          sections: [
            {
              title: "AI ASSISTANT",
              rows: [
                { title: "AI Chat", description: "Ask a question with .ai <text>", id: ".ai" },
                { title: "Translate", description: "Translate text", id: ".translate" },
                { title: "Summarize", description: "Summarize long text", id: ".summarize" },
                { title: "Generate Image", description: "Create an image from a prompt", id: ".imagine" }
              ]
            },
            {
              title: "MEDIA TOOLS",
              rows: [
                { title: "TikTok Downloader", description: "Download a public TikTok video", id: ".tt" },
                { title: "Sticker Maker", description: "Reply to an image with .sticker", id: ".sticker" }
              ]
            },
            {
              title: "QUICK TOOLS",
              rows: [
                { title: "Weather", description: "Check weather by city", id: ".weather" },
                { title: "Ping", description: "Check bot response", id: ".ping" },
                { title: "Bot Status", description: "View bot status and uptime", id: ".status" },
                { title: "Reset AI Memory", description: "Clear this chat's AI memory", id: ".reset" },
                { title: "Owner", description: "View owner contact", id: ".owner" }
              ]
            }
          ]
        })
      }
    ]
  };
}

async function generateImage(prompt) {
  const endpoint = process.env.IMAGE_API_URL;
  const apiKey = process.env.IMAGE_API_KEY;
  if (!endpoint || !apiKey) {
    throw new Error("Image generation is not configured. Add IMAGE_API_URL and IMAGE_API_KEY in Render after deploying the Cloudflare Worker.");
  }
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Authorization": "Bearer " + apiKey,
      "Content-Type": "application/json",
      "Accept": "image/*, application/json"
    },
    body: JSON.stringify({ prompt }),
    signal: AbortSignal.timeout(90000)
  });
  const contentType = response.headers.get("content-type") || "";
  if (!response.ok) {
    const details = contentType.includes("application/json")
      ? (await response.json().catch(() => ({}))).error || "Image API request failed"
      : "Image API returned HTTP " + response.status;
    throw new Error(String(details));
  }
  if (!contentType.startsWith("image/")) {
    const details = contentType.includes("application/json")
      ? (await response.json().catch(() => ({}))).error || "Unexpected response from image API"
      : "Image API did not return an image file";
    throw new Error(String(details));
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  const maxImageBytes = 8 * 1024 * 1024;
  if (!bytes.length) throw new Error("Image API returned an empty image.");
  if (bytes.length > maxImageBytes) throw new Error("Generated image is larger than the 8 MB WhatsApp limit.");
  return { image: bytes, mimetype: contentType.split(";")[0] };
}

async function getWeather(city) {
  const geoResponse = await fetch("https://geocoding-api.open-meteo.com/v1/search?name=" + encodeURIComponent(city) + "&count=1&language=en&format=json", { signal: AbortSignal.timeout(12000) });
  if (!geoResponse.ok) throw new Error("Weather location lookup is unavailable.");
  const geo = await geoResponse.json();
  const place = geo.results?.[0];
  if (!place) throw new Error("I couldn't find that city. Try a nearby major city name.");
  const weatherResponse = await fetch("https://api.open-meteo.com/v1/forecast?latitude=" + place.latitude + "&longitude=" + place.longitude + "&current=temperature_2m,relative_humidity_2m,apparent_temperature,is_day,precipitation,weather_code,wind_speed_10m&timezone=auto", { signal: AbortSignal.timeout(12000) });
  if (!weatherResponse.ok) throw new Error("Weather data is temporarily unavailable.");
  const data = await weatherResponse.json();
  const current = data.current;
  const labels = { 0:"Clear sky",1:"Mainly clear",2:"Partly cloudy",3:"Overcast",45:"Fog",48:"Depositing rime fog",51:"Light drizzle",53:"Drizzle",55:"Dense drizzle",61:"Slight rain",63:"Moderate rain",65:"Heavy rain",71:"Slight snow",73:"Moderate snow",75:"Heavy snow",80:"Rain showers",81:"Moderate rain showers",82:"Violent rain showers",95:"Thunderstorm",96:"Thunderstorm with hail",99:"Thunderstorm with heavy hail" };
  return "Weather • " + place.name + (place.country ? ", " + place.country : "") + "\n" +
    (labels[current.weather_code] || "Current conditions") + "\n" +
    "Temperature: " + current.temperature_2m + "°C (feels " + current.apparent_temperature + "°C)\n" +
    "Humidity: " + current.relative_humidity_2m + "%\n" +
    "Wind: " + current.wind_speed_10m + " km/h\n" +
    "Precipitation: " + current.precipitation + " mm";
}

async function handleStatus(sock, message) {
  if (!config.autoStatusSeen || message.key?.remoteJid !== "status@broadcast") return false;
  if (message.key?.fromMe || !message.key?.id) return true;
  try {
    await sock.readMessages([message.key]);
    logger.debug("Viewed a status update");
  } catch (error) {
    logger.warn({ error: error.message }, "Could not mark status as viewed");
  }
  const statusOwner = message.key.participant;
  if (statusOwner) {
    try {
      await sock.sendMessage("status@broadcast", {
        react: { text: "💖", key: message.key }
      }, { statusJidList: [statusOwner] });
      logger.info({ statusOwner }, "Reacted to status with 💖");
    } catch (error) {
      logger.warn({ error: error.message }, "Could not react to status");
    }
  }
  return true;
}

async function handleCommand(sock, message, text) {
  const jid = message.key.remoteJid;
  const sender = message.key.participant || jid;
  const command = text.slice(config.prefix.length).trim();
  const firstSpace = command.search(/\s/);
  const name = (firstSpace === -1 ? command : command.slice(0, firstSpace)).toLowerCase();
  const argument = firstSpace === -1 ? "" : command.slice(firstSpace).trim();

  if (name === "menu" || name === "help") {
    try {
      const sent = await sendInteractiveMessage(sock, jid, menuMessage());
      if (sent?.key?.id) {
        botSentMessageIds.add(sent.key.id);
        if (botSentMessageIds.size > 500) botSentMessageIds.delete(botSentMessageIds.values().next().value);
      }
    } catch (error) {
      logger.error({ error: error.message, name: error.name, stack: error.stack }, "Interactive menu failed; sending text fallback");
      await sendBotMessage(sock, jid, {
        text: "MEDHAN-MD | MENU\\n\\nAI ASSISTANT\\n.ai <text> — Chat with AI\\n.translate <text> — Translate\\n.summarize <text> — Summarize\\n.imagine <prompt> — Generate image\\n\\nMEDIA TOOLS\\n.tt <link> — TikTok downloader\\n.sticker — Reply to an image\\n\\nQUICK TOOLS\\n.weather <city> — Weather\\n.ping — Ping\\n.status — Bot status\\n.reset — Reset AI memory\\n.owner — Owner contact"
      }, { quoted: message });
    }
    return;
  }
  if (name === "reset") {
    chatHistory.delete(jid);
    await sendBotMessage(sock, jid, { text: "AI memory for this chat has been cleared." }, { quoted: message });
    return;
  }
  if (name === "ping") {
    await sendBotMessage(sock, jid, { text: "Pong! MEDHAN-MD is online and responding." }, { quoted: message });
    return;
  }
  if (name === "status") {
    const uptime = Math.floor((Date.now() - startedAt) / 1000);
    const hours = Math.floor(uptime / 3600);
    const minutes = Math.floor((uptime % 3600) / 60);
    await sendBotMessage(sock, jid, { text:
      "MEDHAN-MD Status\nWhatsApp: " + whatsappState +
      "\nProcess: online\nUptime: " + hours + "h " + minutes + "m" +
      "\nSession backup: " + (sessionBackup.enabled ? "configured" : "disabled") +
      "\nAI: " + (process.env.GEMINI_API_KEY ? "configured" : "not configured")
    }, { quoted: message });
    return;
  }
  if (name === "owner") {
    const owner = process.env.OWNER_NUMBER;
    await sendBotMessage(sock, jid, { text: owner
      ? "Bot owner: " + (process.env.OWNER_NAME || "MEDHAN-MD Owner") + "\nWhatsApp: https://wa.me/" + owner.replace(/\D/g, "")
      : "Owner contact has not been configured yet."
    }, { quoted: message });
    return;
  }
  if (name === "ai") {
    if (!argument) {
      await sendBotMessage(sock, jid, { text: "Usage: .ai <your question>" }, { quoted: message });
      return;
    }
    const reply = await callGemini(jid, argument);
    await sendBotMessage(sock, jid, { text: reply }, { quoted: message });
    return;
  }
  if (name === "translate" || name === "summarize") {
    if (!argument) {
      await sendBotMessage(sock, jid, { text: name === "translate" ? "Usage: .translate <text> (mention a target language if needed)" : "Usage: .summarize <text>" }, { quoted: message });
      return;
    }
    const prompt = name === "translate"
      ? "Translate the following text. If no target language is specified, translate it into English. Return only the translation:\n\n" + argument
      : "Summarize the following text clearly in a few concise bullet points. Preserve important facts:\n\n" + argument;
    const reply = await callGemini(jid, prompt, { remember: false });
    await sendBotMessage(sock, jid, { text: reply }, { quoted: message });
    return;
  }
  if (name === "imagine") {
    if (!argument) {
      await sendBotMessage(sock, jid, { text: "Usage: .imagine <describe the image you want>" }, { quoted: message });
      return;
    }
    await sendBotMessage(sock, jid, { text: "Creating your image. This may take a little while…" }, { quoted: message });
    const result = await generateImage(argument);
    await sendBotMessage(sock, jid, { image: result.image, mimetype: result.mimetype, caption: "Generated by MEDHAN-MD" }, { quoted: message });
    return;
  }
  if (name === "weather") {
    if (!argument) {
      await sendBotMessage(sock, jid, { text: "Usage: .weather <city>  (example: .weather Colombo)" }, { quoted: message });
      return;
    }
    const weather = await getWeather(argument);
    await sendBotMessage(sock, jid, { text: weather }, { quoted: message });
    return;
  }
  if (name === "sticker") {
    const quoted = message.message?.extendedTextMessage?.contextInfo?.quotedMessage;
    const quotedContent = quoted ? unwrapMessage(quoted) : null;
    const source = quotedContent?.imageMessage
      ? { key: message.key, message: { imageMessage: quotedContent.imageMessage } }
      : (unwrapMessage(message.message)?.imageMessage ? message : null);
    if (!source) {
      await sendBotMessage(sock, jid, { text: "Reply to an image with .sticker to convert it into a sticker." }, { quoted: message });
      return;
    }
    const buffer = await downloadMediaMessage(source, "buffer", {}, { logger, reuploadRequest: sock.updateMediaMessage });
    const sticker = await sharp(buffer).rotate().resize(512, 512, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } }).webp().toBuffer();
    await sendBotMessage(sock, jid, { sticker }, { quoted: message });
    return;
  }
  if (name === "tt" || name === "tiktok") {
    const url = argument.split(/\s+/)[0];
    if (!url) {
      await sendBotMessage(sock, jid, { text: "Send a public TikTok link like: .tt https://www.tiktok.com/@user/video/..." }, { quoted: message });
      return;
    }
    await sendBotMessage(sock, jid, { text: "Downloading the public TikTok video…" }, { quoted: message });
    try {
      const result = await downloadTikTok(url, config.maxVideoBytes);
      await sendBotMessage(sock, jid, { video: result.video, mimetype: "video/mp4", fileName: "medhan-tiktok.mp4", caption: result.title }, { quoted: message });
      logger.info({ sender, bytes: result.video.length }, "TikTok video sent");
    } catch (error) {
      logger.warn({ error: error.message }, "TikTok download failed");
      await sendBotMessage(sock, jid, { text: "Download failed: " + error.message + "\nTry another public video link later." }, { quoted: message });
    }
    return;
  }
  await sendBotMessage(sock, jid, { text: "Unknown command. Send .menu to see available commands." }, { quoted: message });
}

function scheduleReconnect() {
  if (shuttingDown || reconnectTimer) return;
  const delay = reconnectDelay + Math.floor(Math.random() * 1000);
  logger.warn({ delay }, "WhatsApp reconnect scheduled");
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = undefined;
    whatsappState = "connecting";
    try { await connectWhatsApp(); }
    catch (error) { logger.error({ error }, "Reconnect attempt failed"); scheduleReconnect(); }
  }, delay);
  reconnectDelay = Math.min(reconnectDelay * 2, 60000);
}

async function connectWhatsApp() {
  if (shuttingDown) return;
  if (sessionBackup.enabled) {
    await sessionBackup.restore();
    if (!backupInterval) {
      backupInterval = setInterval(() => { sessionBackup.backup().catch(error => logger.warn({ error: error.message }, "Session backup failed")); }, 15000);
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
    try { await auth.saveCreds(); if (sessionBackup.enabled) sessionBackup.backup().catch(error => logger.warn({ error: error.message }, "Session backup failed")); }
    catch (error) { logger.error({ error: error.message }, "Could not save WhatsApp credentials"); }
  });
  sock.ev.on("connection.update", ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      whatsappState = "awaiting_qr";
      logger.info("Scan this QR using WhatsApp > Linked devices > Link a device");
      qrcode.generate(qr, { small: true });
    }
    if (connection === "open") { whatsappState = "connected"; reconnectDelay = 2000; logger.info("WhatsApp connected"); }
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
      if (message.key.fromMe && botSentMessageIds.has(message.key.id)) continue;
      const text = getText(message.message);
      if (!text) continue;
      try {
        if (text.startsWith(config.prefix)) await handleCommand(sock, message, text);
        else {
          const reply = await callGemini(message.key.remoteJid, text);
          await sendBotMessage(sock, message.key.remoteJid, { text: reply }, { quoted: message });
        }
      } catch (error) {
        logger.error({ error: error.message, name: error.name }, "Message handler failed");
        await sendBotMessage(sock, message.key.remoteJid, { text: "Sorry, I couldn't complete that request. " + error.message }, { quoted: message }).catch(() => {});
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
  } catch (error) { logger.warn({ error: error.message }, "Error while closing WhatsApp socket"); }
  await sessionBackup.close().catch(error => logger.warn({ error: error.message }, "Could not close session backup client"));
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 10000).unref();
}

process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));
process.on("unhandledRejection", error => logger.error({ error }, "Unhandled promise rejection"));
process.on("uncaughtException", error => { logger.fatal({ error }, "Uncaught exception"); process.exit(1); });

connectWhatsApp().catch(error => { logger.fatal({ error }, "Initial WhatsApp connection failed"); process.exit(1); });
