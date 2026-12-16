const API_BASE = "https://api.themoviedb.org/3";
const IMAGE_BASE = "https://image.tmdb.org/t/p/w500";

async function tmdb(path, params = {}) {
  const key = process.env.TMDB_API_KEY;
  if (!key) throw new Error("Movie search is not configured yet. Add TMDB_API_KEY to the bot environment.");
  const url = new URL(API_BASE + path);
  url.searchParams.set("api_key", key);
  url.searchParams.set("language", "en-US");
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(name, String(value));
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.status_message || "Movie database request failed (HTTP " + response.status + ").");
  return data;
}

function yearOf(item) {
  const date = item.release_date || item.first_air_date || "";
  return date ? date.slice(0, 4) : "Year unknown";
}

function ratingOf(item) {
  return Number.isFinite(item.vote_average) ? item.vote_average.toFixed(1) + "/10" : "Not rated";
}

function details(item, type) {
  const title = item.title || item.name || "Untitled";
  const overview = item.overview || "No synopsis is available.";
  const id = item.id;
  const url = "https://www.themoviedb.org/" + type + "/" + id;
  return {
    title,
    text: "🎬 " + title + " (" + yearOf(item) + ")\n" +
      "Rating: " + ratingOf(item) + "\n" +
      "Type: " + (type === "movie" ? "Movie" : "TV Series") + "\n\n" +
      overview.slice(0, 850) + "\n\nTMDB: " + url,
    poster: item.poster_path ? IMAGE_BASE + item.poster_path : null,
    url
  };
}

export async function handleMovieCommand(sock, message, name, argument) {
  const jid = message.key.remoteJid;
  const query = argument.trim();
  if (!["movie", "tv", "trailer", "watch"].includes(name)) return false;

  if (!query) {
    const usage = {
      movie: ".movie <title> — Search movies",
      tv: ".tv <title> — Search TV series",
      trailer: ".trailer <title> — Find an official trailer",
      watch: ".watch <title> — Find listed streaming providers"
    };
    await sock.sendMessage(jid, { text: "Usage: " + usage[name] }, { quoted: message });
    return true;
  }

  let type = name === "tv" ? "tv" : "movie";
  let results;
  if (name === "movie" || name === "tv") {
    const data = await tmdb("/search/" + type, { query, include_adult: "false", page: 1 });
    results = (data.results || []).slice(0, 5);
    if (!results.length) {
      await sock.sendMessage(jid, { text: "No results found for: " + query }, { quoted: message });
      return true;
    }
    const cards = results.map((item, index) => {
      const info = details(item, type);
      return (index + 1) + ". " + info.title + " (" + yearOf(item) + ")\n" +
        "Rating: " + ratingOf(item) + "\n" + info.url;
    });
    await sock.sendMessage(jid, { text: "MEDHAN-MD • " + (type === "movie" ? "MOVIE SEARCH" : "TV SEARCH") +
      "\n\n" + cards.join("\n\n") +
      "\n\nUse .movie <exact title> or .tv <exact title> to view details." }, { quoted: message });
    return true;
  }

  const search = await tmdb("/search/movie", { query, include_adult: "false", page: 1 });
  const item = (search.results || [])[0];
  if (!item) {
    await sock.sendMessage(jid, { text: "No movie found for: " + query }, { quoted: message });
    return true;
  }
  const info = details(item, "movie");

  if (name === "trailer") {
    const videos = await tmdb("/movie/" + item.id + "/videos");
    const trailer = (videos.results || []).find(video =>
      video.site === "YouTube" && video.type === "Trailer" && video.official
    ) || (videos.results || []).find(video => video.site === "YouTube" && video.type === "Trailer");
    if (!trailer) {
      await sock.sendMessage(jid, { text: "No official trailer is listed for " + info.title + ".\n" + info.url }, { quoted: message });
      return true;
    }
    await sock.sendMessage(jid, { text: info.title + " — Trailer\nhttps://www.youtube.com/watch?v=" + trailer.key +
      "\n\nSource: TMDB / YouTube" }, { quoted: message });
    return true;
  }

  if (name === "watch") {
    const providers = await tmdb("/movie/" + item.id + "/watch/providers");
    const region = providers.results?.LK || providers.results?.US;
    if (!region) {
      await sock.sendMessage(jid, { text: info.title + "\nNo streaming provider listing is currently available for Sri Lanka or the default region.\n" + info.url }, { quoted: message });
      return true;
    }
    const groups = ["flatrate", "rent", "buy"];
    const lines = groups.flatMap(group => (region[group] || []).map(provider => {
      const label = group === "flatrate" ? "Stream" : group === "rent" ? "Rent" : "Buy";
      return label + ": " + provider.provider_name;
    }));
    await sock.sendMessage(jid, { text: info.title + "\n\n" + (lines.join("\n") || "No provider details listed.") +
      (region.link ? "\n\nProvider links: " + region.link : "") +
      "\n\nThis lists legal viewing options; it does not download copyrighted films." }, { quoted: message });
    return true;
  }

  if (info.poster) {
    await sock.sendMessage(jid, { image: { url: info.poster }, caption: info.text }, { quoted: message });
  } else {
    await sock.sendMessage(jid, { text: info.text }, { quoted: message });
  }
  return true;
}
