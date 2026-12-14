import { createServer } from "node:http";
import { randomBytes, createHash, timingSafeEqual, createCipheriv, createDecipheriv } from "node:crypto";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import mqtt from "mqtt";
import { parseSyncedLyrics, plainLyricsLines, rankLyricsCandidates } from "../lib/lyrics-matching.mjs";

const port = Number(process.env.PORT || 3000);
const clientId = required("SPOTIFY_CLIENT_ID");
const redirectUri = required("SPOTIFY_REDIRECT_URI");
const artworkProxyBase = (process.env.ARTWORK_PROXY_BASE_URL || "https://my-esp32-spotify-deck.vercel.app").replace(/\/$/, "");
const mqttUrl = required("MQTT_URL");
const mqttUsername = required("MQTT_USERNAME");
const mqttPassword = required("MQTT_PASSWORD");
const adminPassword = required("WORKER_ADMIN_PASSWORD");
const encryptionKey = Buffer.from(required("TOKEN_ENCRYPTION_KEY"), "hex");
if (encryptionKey.length !== 32) throw new Error("TOKEN_ENCRYPTION_KEY must be 64 hexadecimal characters.");
if (adminPassword.length < 24) throw new Error("WORKER_ADMIN_PASSWORD must be at least 24 characters.");
if (!redirectUri.startsWith("https://")) throw new Error("SPOTIFY_REDIRECT_URI must use HTTPS.");
if (!/^(wss|mqtts):$/.test(new URL(mqttUrl).protocol)) throw new Error("MQTT_URL must use a secure wss:// or mqtts:// connection.");

const tokenPath = process.env.TOKEN_FILE || "/var/data/spotify-token.enc";
const mqttTopic = "spotifydeck/001/nowplaying";
const syncTopic = "spotifydeck/001/sync";
const playbackPollMs = 1000;
const scopes = "user-read-playback-state user-read-currently-playing";
const authStates = new Map();
const authAttempts = new Map();
const lyricsCache = new Map();
const lyricsRequests = new Map();
let tokens = null;
let spotifyRequestInFlight = false;
let mqttClient = null;
let currentTrackKey = "";
let latestPayload = null;
let spotifyBackoffUntil = 0;
let refreshRequestedDuringPoll = false;
let lastSyncHintAt = 0;
let forceNextPollPublish = false;
let resetProgressOnNextPoll = false;
let lastProgressSample = null;
let lastPublishSignature = "";
let lastPublishedProgress = 0;
let lastPublishedAt = 0;

const emptyPayload = { device: "001", source: "worker", track_id: "", title: "", artist: "", album: "", playing: false, progress_ms: 0, duration_ms: 0, volume: 0, synced_at: 0, artwork_url: "", current_lyric: "", lyrics: [] };

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function encrypt(value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey, iv);
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return JSON.stringify({ iv: iv.toString("hex"), tag: cipher.getAuthTag().toString("hex"), data: encrypted.toString("hex") });
}

function decrypt(value) {
  const record = JSON.parse(value);
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey, Buffer.from(record.iv, "hex"));
  decipher.setAuthTag(Buffer.from(record.tag, "hex"));
  return Buffer.concat([decipher.update(Buffer.from(record.data, "hex")), decipher.final()]).toString("utf8");
}

async function persistRefreshToken(refreshToken) {
  await mkdir(dirname(tokenPath), { recursive: true });
  await writeFile(tokenPath, encrypt(refreshToken), { mode: 0o600 });
}

async function loadRefreshToken() {
  try { return decrypt(await readFile(tokenPath, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

function checkAdminPassword(value) {
  const candidate = Buffer.from(String(value || ""));
  const expected = Buffer.from(adminPassword);
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

function send(res, status, body, contentType = "text/plain; charset=utf-8") {
  res.writeHead(status, { "Content-Type": contentType, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  res.end(body);
}

function currentLyric(lines, progressMs) {
  if (!lines.length || (lines.length > 1 && lines.every((line) => line.time_ms === 0))) return "";
  let low = 0, high = lines.length - 1, active = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (lines[mid].time_ms <= progressMs + 150) { active = mid; low = mid + 1; }
    else high = mid - 1;
  }
  return active >= 0 ? lines[active].text : "";
}

function stabilizeProgress(trackKey, positionMs, playing, now, reset = false) {
  if (reset) lastProgressSample = null;
  const previous = lastProgressSample;
  if (previous?.trackKey === trackKey && previous.playing && playing) {
    const elapsed = Math.max(0, Math.min(now - previous.at, 5000));
    const expected = previous.positionMs + elapsed;
    // Spotify playback reads can briefly report an older progress value. Ignore
    // small backwards corrections so the active lyric cannot bounce to a prior line.
    if (positionMs < expected && expected - positionMs <= 2500) {
      positionMs = Math.max(positionMs, previous.positionMs);
    }
  }
  lastProgressSample = { trackKey, positionMs, playing, at: now };
  return positionMs;
}

function publishNowPlaying(payload, force = false) {
  if (!mqttClient?.connected) return false;
  const now = Date.now();
  const { progress_ms: _progress, synced_at: _syncedAt, ...stableState } = payload;
  const signature = JSON.stringify(stableState);
  const progressChanged = Math.abs(payload.progress_ms - lastPublishedProgress) >= 5000;
  const heartbeatDue = now - lastPublishedAt >= 5000;
  if (!force && signature === lastPublishSignature && !progressChanged && !heartbeatDue) return false;
  mqttClient.publish(mqttTopic, JSON.stringify(payload), { qos: 0, retain: true });
  lastPublishSignature = signature;
  lastPublishedProgress = payload.progress_ms;
  lastPublishedAt = now;
  return true;
}

async function exchangeToken(body) {
  const response = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: clientId, ...body }),
  });
  if (!response.ok) throw new Error(`Spotify token request failed (${response.status}).`);
  return response.json();
}

async function accessToken() {
  if (!tokens) return null;
  if (tokens.expiresAt < Date.now() + 30_000) {
    const refreshed = await exchangeToken({ grant_type: "refresh_token", refresh_token: tokens.refreshToken });
    tokens.accessToken = refreshed.access_token;
    tokens.expiresAt = Date.now() + refreshed.expires_in * 1000;
    tokens.refreshToken = refreshed.refresh_token || tokens.refreshToken;
    await persistRefreshToken(tokens.refreshToken);
  }
  return tokens.accessToken;
}

async function lyricsFor(track) {
  const query = new URLSearchParams({ track_name: track.title, artist_name: track.artist });
  if (track.album) query.set("album_name", track.album);
  if (track.duration_ms) query.set("duration", String(Math.round(track.duration_ms / 1000)));
  const key = query.toString();
  if (lyricsCache.has(key)) return lyricsCache.get(key);
  if (lyricsRequests.has(key)) return lyricsRequests.get(key);
  const request = (async () => {
    try {
      const headers = { "Lrclib-Client": "Spotify Deck Pro/1.0.0 (https://my-esp32-spotify-deck.vercel.app)" };
      const response = await fetch(`https://lrclib.net/api/get?${query}`, {
        headers,
        signal: AbortSignal.timeout(8000),
      });
      let exactRecord = null;
      if (response.ok) exactRecord = await response.json();
      else if (response.status !== 404) return [];

      if (exactRecord?.instrumental) return [];
      const exactSynced = exactRecord?.syncedLyrics ? parseSyncedLyrics(exactRecord.syncedLyrics) : [];
      if (exactSynced.length) return exactSynced;
      const plainFallback = plainLyricsLines(exactRecord?.plainLyrics);

      const searchParams = new URLSearchParams({ track_name: track.title, artist_name: track.artist });
      let searchResponse;
      try {
        searchResponse = await fetch(`https://lrclib.net/api/search?${searchParams}`, {
          headers,
          signal: AbortSignal.timeout(8000),
        });
      } catch {
        return plainFallback;
      }
      if (!searchResponse.ok) return plainFallback;

      const records = await searchResponse.json();
      const candidates = rankLyricsCandidates(records, track.title, track.artist, track.album, track.duration_ms);
      for (const candidate of candidates) {
        if (!candidate.syncedLyrics) continue;
        const synced = parseSyncedLyrics(candidate.syncedLyrics);
        if (synced.length) return synced;
      }
      const plainCandidate = candidates.find((candidate) => candidate.plainLyrics);
      return plainFallback.length ? plainFallback : plainLyricsLines(plainCandidate?.plainLyrics);
    } catch {
      return [];
    }
  })().then((result) => {
    if (lyricsCache.size >= 100) lyricsCache.delete(lyricsCache.keys().next().value);
    lyricsCache.set(key, result);
    return result;
  }).finally(() => lyricsRequests.delete(key));
  lyricsRequests.set(key, request);
  return request;
}

async function prefetchQueuedLyrics(accessTokenValue, currentTrackId) {
  try {
    const response = await fetch("https://api.spotify.com/v1/me/player/queue", {
      headers: { Authorization: `Bearer ${accessTokenValue}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return;
    const data = await response.json();
    const upcoming = (Array.isArray(data.queue) ? data.queue : [])
      .filter((item) => item?.type === "track" && item.id !== currentTrackId && item.name)
      .slice(0, 3);
    for (const item of upcoming) {
      const queuedTrack = {
        title: item.name,
        artist: (item.artists || []).map((artist) => artist.name).join(", "),
        album: item.album?.name || "",
        duration_ms: item.duration_ms || 0,
      };
      void lyricsFor(queuedTrack);
      void prewarmArtwork(item);
    }
  } catch {
    // Queue prefetch is best effort; current-track lookup remains independent.
  }
}

function optimizedArtworkUrl(track) {
  const images = Array.isArray(track?.album?.images) ? track.album.images : [];
  const available = images
    .filter((image) => typeof image?.url === "string")
    .sort((a, b) => (Number(a.width) || Number.MAX_SAFE_INTEGER) - (Number(b.width) || Number.MAX_SAFE_INTEGER));
  const artwork = available[0];
  return artwork?.url
    ? `${artworkProxyBase}/api/artwork?url=${encodeURIComponent(artwork.url)}&v=2`
    : "";
}

async function prewarmArtwork(track) {
  const url = optimizedArtworkUrl(track);
  if (!url) return;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
    if (response.ok) await response.arrayBuffer();
  } catch {
    // Image prewarming is best effort; the ESP32 can still request it on demand.
  }
}

async function publishPlayback() {
  if (!tokens || !mqttClient?.connected || spotifyRequestInFlight || Date.now() < spotifyBackoffUntil) return;
  const forcePublish = forceNextPollPublish;
  forceNextPollPublish = false;
  const resetProgress = resetProgressOnNextPoll;
  resetProgressOnNextPoll = false;
  spotifyRequestInFlight = true;
  try {
    const token = await accessToken();
    const response = await fetch("https://api.spotify.com/v1/me/player", {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(8000),
    });
    if (response.status === 204) {
      currentTrackKey = "";
      lastProgressSample = null;
      latestPayload = { ...emptyPayload, synced_at: Date.now() };
      publishNowPlaying(latestPayload, forcePublish);
      return;
    }
    if (response.status === 401) { tokens.expiresAt = 0; return; }
    if (response.status === 429) {
      const retryAfterSeconds = Number(response.headers.get("Retry-After")) || 5;
      spotifyBackoffUntil = Date.now() + Math.max(1000, retryAfterSeconds * 1000);
      console.warn(`[worker] Spotify rate limited playback polling; pausing for ${Math.ceil((spotifyBackoffUntil - Date.now()) / 1000)} seconds`);
      return;
    }
    if (!response.ok) throw new Error(`Spotify playback request failed (${response.status}).`);
    const data = await response.json();
    if (!data.item) {
      currentTrackKey = "";
      lastProgressSample = null;
      latestPayload = { ...emptyPayload, synced_at: Date.now() };
      publishNowPlaying(latestPayload, forcePublish);
      return;
    }
    const track = {
      title: data.item.name || "", artist: (data.item.artists || []).map((artist) => artist.name).join(", "),
      album: data.item.album?.name || "", duration_ms: data.item.duration_ms || 0,
    };
    const trackKey = `${data.item.id || track.title}|${track.artist}|${track.album}|${track.duration_ms}`;
    const lyricsParams = new URLSearchParams({ track_name: track.title, artist_name: track.artist });
    if (track.album) lyricsParams.set("album_name", track.album);
    if (track.duration_ms) lyricsParams.set("duration", String(Math.round(track.duration_ms / 1000)));
    const lyricsKey = lyricsParams.toString();
    const trackChanged = trackKey !== currentTrackKey;
    currentTrackKey = trackKey;
    const syncedAt = Date.now();
    const progressMs = stabilizeProgress(trackKey, data.progress_ms || 0, Boolean(data.is_playing), syncedAt, resetProgress);
    const payload = {
      device: "001", source: "worker", track_id: data.item.id || "", ...track, playing: Boolean(data.is_playing), progress_ms: progressMs,
      volume: data.device?.volume_percent ?? 0,
      synced_at: syncedAt,
      artwork_url: optimizedArtworkUrl(data.item),
      lyrics: lyricsCache.get(lyricsKey) || [],
    };
    payload.current_lyric = currentLyric(payload.lyrics, payload.progress_ms);
    latestPayload = payload;
    publishNowPlaying(payload, forcePublish);
    if (trackChanged) void prefetchQueuedLyrics(token, data.item.id);
    if (!lyricsCache.has(lyricsKey)) void lyricsFor(track).then((lyrics) => {
      if (currentTrackKey !== trackKey || !latestPayload) return;
      latestPayload = { ...latestPayload, lyrics };
      latestPayload.current_lyric = currentLyric(lyrics, latestPayload.progress_ms);
      publishNowPlaying(latestPayload, true);
    });
  } catch (error) {
    console.error("[worker] playback sync failed:", error.message);
  } finally {
    spotifyRequestInFlight = false;
    if (refreshRequestedDuringPoll) {
      refreshRequestedDuringPoll = false;
      setTimeout(() => void publishPlayback(), 100);
    }
  }
}

function requestPlaybackRefresh() {
  forceNextPollPublish = true;
  if (spotifyRequestInFlight) {
    refreshRequestedDuringPoll = true;
    return;
  }
  setTimeout(() => void publishPlayback(), 100);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  if (req.method === "GET" && url.pathname === "/health") return send(res, 200, "ok");
  if (req.method === "GET" && url.pathname === "/") {
    const status = tokens ? "Spotify connected. Playback sync is active." : "Connect Spotify to enable ESP32 sync while the dashboard is closed.";
    return send(res, 200, `<!doctype html><meta name="viewport" content="width=device-width"><title>Spotify Deck Sync</title><main style="font:16px system-ui;max-width:480px;margin:12vh auto;padding:24px"><h1>Spotify Deck background sync</h1><p>${status}</p><form method="post" action="/auth/start"><label>Worker admin password<br><input name="password" type="password" required autocomplete="current-password"></label><p><button>Connect Spotify</button></p></form></main>`, "text/html; charset=utf-8");
  }
  if (req.method === "POST" && url.pathname === "/auth/start") {
    const remote = req.socket.remoteAddress || "unknown";
    const attempts = authAttempts.get(remote) || { count: 0, resetAt: Date.now() + 60_000 };
    if (attempts.resetAt <= Date.now()) { attempts.count = 0; attempts.resetAt = Date.now() + 60_000; }
    if (attempts.count >= 10) return send(res, 429, "Too many attempts. Wait one minute and try again.");
    attempts.count++;
    authAttempts.set(remote, attempts);
    let raw = "";
    for await (const chunk of req) { raw += chunk; if (raw.length > 4096) return send(res, 413, "Request too large."); }
    const form = new URLSearchParams(raw);
    if (!checkAdminPassword(form.get("password"))) return send(res, 401, "Invalid worker password.");
    authAttempts.delete(remote);
    for (const [savedState, auth] of authStates) if (Date.now() - auth.createdAt > 10 * 60_000) authStates.delete(savedState);
    const state = randomBytes(24).toString("hex");
    const verifier = randomBytes(48).toString("base64url");
    authStates.set(state, { verifier, createdAt: Date.now() });
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const params = new URLSearchParams({ client_id: clientId, response_type: "code", redirect_uri: redirectUri, scope: scopes, state, code_challenge_method: "S256", code_challenge: challenge });
    res.writeHead(303, { Location: `https://accounts.spotify.com/authorize?${params}`, "Cache-Control": "no-store" });
    return res.end();
  }
  if (req.method === "GET" && url.pathname === "/spotify/callback") {
    const state = url.searchParams.get("state");
    const auth = authStates.get(state);
    authStates.delete(state);
    if (!auth || Date.now() - auth.createdAt > 10 * 60_000) return send(res, 400, "Spotify sign-in state expired. Start again.");
    if (url.searchParams.has("error")) return send(res, 400, "Spotify authorization was declined.");
    try {
      const result = await exchangeToken({ grant_type: "authorization_code", code: url.searchParams.get("code") || "", redirect_uri: redirectUri, code_verifier: auth.verifier });
      if (!result.access_token || !result.refresh_token) throw new Error("Spotify did not provide the required tokens.");
      tokens = { accessToken: result.access_token, refreshToken: result.refresh_token, expiresAt: Date.now() + result.expires_in * 1000 };
      await persistRefreshToken(tokens.refreshToken);
      void publishPlayback();
      return send(res, 200, "Spotify connected. You can close this page; the ESP32 sync will keep running.");
    } catch (error) { console.error("[worker] Spotify authorization failed:", error.message); return send(res, 502, "Spotify connection failed. Check the worker logs and try again."); }
  }
  send(res, 404, "Not found.");
});

try {
  const refreshToken = await loadRefreshToken();
  if (refreshToken) tokens = { accessToken: "", refreshToken, expiresAt: 0 };
} catch (error) { console.error("[worker] stored token could not be decrypted; reconnect Spotify:", error.message); }

mqttClient = mqtt.connect(mqttUrl, { username: mqttUsername, password: mqttPassword, clientId: `spotifydeck_worker_${randomBytes(8).toString("hex")}`, clean: true, reconnectPeriod: 3000, connectTimeout: 10000, keepalive: 30 });
mqttClient.on("connect", () => {
  console.info("[worker] MQTT connected");
  mqttClient.subscribe(syncTopic, { qos: 0 }, (error) => {
    if (error) console.error("[worker] sync topic subscription failed:", error.message);
    else console.info("[worker] listening for playback refresh hints");
  });
  if (tokens) void publishPlayback();
});
mqttClient.on("message", (topic, payload) => {
  if (topic !== syncTopic || payload.length > 512) return;
  try {
    const message = JSON.parse(payload.toString());
    if (message.device !== "001") return;
    const now = Date.now();
    if (now - lastSyncHintAt < 250) return;
    lastSyncHintAt = now;
    resetProgressOnNextPoll = true;
    requestPlaybackRefresh();
  } catch {
    // Ignore malformed refresh hints.
  }
});
mqttClient.on("error", (error) => console.error("[worker] MQTT error:", error.message));
const pollTimer = setInterval(() => void publishPlayback(), playbackPollMs);
server.listen(port, "0.0.0.0", () => console.info(`[worker] listening on ${port}`));
process.on("SIGTERM", () => { clearInterval(pollTimer); mqttClient.end(true); server.close(() => process.exit(0)); });
