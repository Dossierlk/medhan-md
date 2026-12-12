import axios from "axios";

const TIKTOK_HOSTS = new Set(["tiktok.com", "www.tiktok.com", "m.tiktok.com", "vm.tiktok.com", "vt.tiktok.com"]);
const VIDEO_HOSTS = [
  "tikwm.com",
  "tiktokcdn.com",
  "tiktokv.com",
  "byteoversea.com",
  "ibytedtos.com",
  "muscdn.com",
  "akamaized.net"
];

function isAllowedVideoHost(hostname) {
  const host = hostname.toLowerCase();
  return VIDEO_HOSTS.some(domain => host === domain || host.endsWith("." + domain));
}

export function isTikTokUrl(value) {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    return url.protocol === "https:" && (TIKTOK_HOSTS.has(host) || host.endsWith(".tiktok.com"));
  } catch {
    return false;
  }
}

export async function downloadTikTok(url, maxBytes) {
  if (!isTikTokUrl(url)) throw new Error("Please provide a valid public TikTok video URL.");

  let payload;
  try {
    const api = await axios.get("https://www.tikwm.com/api/", {
      params: { url, hd: 1 },
      timeout: 25000,
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; MEDHAN-MD/1.0)",
        "Accept": "application/json, text/plain, */*",
        "Referer": "https://www.tikwm.com/"
      },
      maxContentLength: 2 * 1024 * 1024
    });
    payload = api.data;
  } catch (error) {
    const status = error.response?.status;
    if (status) throw new Error("TikTok provider returned HTTP " + status + ". The provider may be busy; try again later.");
    throw new Error("Could not reach the TikTok download provider. Check provider availability and try again.");
  }

  if (!payload || typeof payload !== "object") throw new Error("TikTok provider returned an invalid response.");
  if (Number(payload.code) !== 0 || !payload.data) {
    const message = String(payload.msg || payload.message || "").trim();
    throw new Error(message ? "Provider: " + message : "The provider could not process this public link.");
  }

  const videoUrl = payload.data.hdplay || payload.data.play || payload.data.wmplay;
  if (typeof videoUrl !== "string" || !videoUrl) throw new Error("No downloadable video was returned for this link.");

  let parsedVideoUrl;
  try { parsedVideoUrl = new URL(videoUrl, "https://www.tikwm.com/"); }
  catch { throw new Error("The provider returned an invalid video URL."); }

  if (parsedVideoUrl.protocol !== "https:" || !isAllowedVideoHost(parsedVideoUrl.hostname)) {
    throw new Error("The provider returned an unsupported video host.");
  }

  let response;
  try {
    response = await axios.get(parsedVideoUrl.toString(), {
      responseType: "arraybuffer",
      timeout: 60000,
      maxContentLength: maxBytes,
      maxBodyLength: maxBytes,
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36",
        "Referer": "https://www.tikwm.com/"
      },
      validateStatus: status => status >= 200 && status < 300
    });
  } catch (error) {
    if (error.code === "ERR_BAD_RESPONSE" || error.response?.status) {
      throw new Error("The video host refused the download (HTTP " + (error.response?.status || "error") + "). Try another public video.");
    }
    if (error.code === "ERR_FR_MAX_BODY_LENGTH_EXCEEDED" || error.code === "ERR_BAD_REQUEST") {
      throw new Error("The video is larger than the configured upload limit.");
    }
    throw new Error("Could not download the video from its CDN. Try again later.");
  }

  const video = Buffer.from(response.data);
  if (!video.length) throw new Error("The provider returned an empty video.");
  if (video.length > maxBytes) throw new Error("The video exceeds the configured " + Math.round(maxBytes / 1024 / 1024) + " MB limit.");

  return {
    video,
    title: String(payload.data.title || "TikTok video").slice(0, 180)
  };
}
