const toBoolean = (value, fallback = false) => {
  if (value === undefined || value === null || value === "") return fallback;
  return ["1", "true", "yes", "on"].includes(String(value).toLowerCase());
};

const rawMaxVideoMb = Number.parseInt(process.env.MAX_VIDEO_MB ?? "16", 10);
const maxVideoMb = Number.isFinite(rawMaxVideoMb) ? rawMaxVideoMb : 16;

export const config = Object.freeze({
  port: Number.parseInt(process.env.PORT ?? "10000", 10),
  botName: process.env.BOT_NAME?.trim() || "MEDHAN-MD",
  prefix: process.env.PREFIX || ".",
  autoStatusSeen: toBoolean(process.env.AUTO_STATUS_SEEN, true),
  maxVideoBytes: Math.min(Math.max(maxVideoMb, 1), 32) * 1024 * 1024,
  authDirectory: process.env.AUTH_DIR || "./auth_info"
});
