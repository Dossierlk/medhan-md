import axios from "axios";

const TIKTOK_HOSTS = new Set([
  "tiktok.com",
  "www.tiktok.com",
  "m.tiktok.com",
  "vm.tiktok.com",
  "vt.tiktok.com"
]);

export function isTikTokUrl(value) {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    return url.protocol === "https:" && (
      TIKTOK_HOSTS.has(host) || host.endsWith(".tiktok.com")
    );
  } catch {
    return false;
  }
}

export async function downloadTikTok(url, maxBytes) {
  if (!isTikTokUrl(url)) {
    throw new Error("Please provide a valid public TikTok video URL.");
  }

  // TikWM is a third-party service, not an official TikTok API.
  const api = await axios.get("https://www.tikwm.com/api/", {
    params: { url, hd: 1 },
    timeout: 20000,
    headers: { "User-Agent": "MEDHAN-MD/1.0" },
    maxContentLength: 1024 * 1024
  });

  const payload = api.data;
  if (payload?.code !== 0 || !payload?.data) {
    throw new Error(payload?.msg || "The TikTok service could not process this link.");
  }

  const videoUrl = payload.data.hdplay || payload.data.play || payload.data.wmplay;
  if (!videoUrl) {
    throw new Error("No downloadable video was returned for this link.");
  }

  const parsedVideoUrl = new URL(videoUrl, "https://www.tikwm.com/");
  const host = parsedVideoUrl.hostname.toLowerCase();
  if (
    parsedVideoUrl.protocol !== "https:" ||
    !(host === "tikwm.com" || host.endsWith(".tikwm.com"))
  ) {
    throw new Error("The download service returned an unexpected video host.");
  }

  const response = await axios.get(parsedVideoUrl.toString(), {
    responseType: "arraybuffer",
    timeout: 45000,
    maxContentLength: maxBytes,
    maxBodyLength: maxBytes,
    headers: { "User-Agent": "Mozilla/5.0 MEDHAN-MD/1.0" }
  });

  const video = Buffer.from(response.data);
  if (!video.length || video.length > maxBytes) {
    throw new Error("The video is empty or exceeds the configured size limit.");
  }

  return {
    video,
    title: String(payload.data.title || "TikTok video").slice(0, 180)
  };
}
