import type { Track } from "@/types/spotify";
import { EMPTY_TRACK } from "@/types/spotify";
import type { Tokens } from "@/lib/spotify-auth";

type SpotifyErrorBody = { error?: { message?: string } | string };

export async function spotifyRequest(
  path: string,
  tokens: Tokens,
  method = "GET",
  body?: unknown,
): Promise<{ data: any; tokens: Tokens; status: number }> {
  let current = tokens;
  if (current.expires_at < Date.now() + 30_000 && current.refresh_token) {
    const { refreshTokens } = await import("@/lib/spotify-auth");
    current = await refreshTokens(current.refresh_token);
  }

  const requestUrl = `https://api.spotify.com/v1${path}`;
  const send = async () => {
    const response = await fetch(requestUrl, {
      method,
      headers: {
        Authorization: `Bearer ${current.access_token}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (path.startsWith("/me/library") || path === "/me/player/currently-playing" || path === "/me" || path === "/me") {
      console.info("[Spotify API]", {
        method,
        url: requestUrl,
        authorization: current.access_token ? "Bearer present" : "missing",
        status: response.status,
      });
    }
    return response;
  };

  let response = await send();
  if (response.status === 401 && current.refresh_token) {
    const { refreshTokens } = await import("@/lib/spotify-auth");
    current = await refreshTokens(current.refresh_token);
    response = await send();
  }
  if (response.status === 204) return { data: null, tokens: current, status: response.status };
  if (!response.ok) {
    let detail = "";
    try {
      const payload = await response.json() as SpotifyErrorBody;
      detail = typeof payload.error === "string"
        ? payload.error
        : payload.error?.message || "";
    } catch {
      // Keep the status-based message when Spotify returns no JSON body.
    }
    console.warn("[Spotify API] playback request failed", {
      method,
      path,
      status: response.status,
      detail: detail || undefined,
    });
    const suffix = detail ? ` Spotify: ${detail}` : "";
    if (response.status === 401) throw new Error(`Spotify authorization expired. Sign in again.${suffix}`);
    if (response.status === 403) {
      if (path.startsWith("/me/library") || path === "/me/player/currently-playing" || path === "/me") {
        throw new Error(`Spotify authorization required. Sign out and reconnect to grant the required Spotify permissions.${suffix}`);
      }
      throw new Error(`Spotify denied this playback command. Check Premium eligibility and account permissions.${suffix}`);
    }
    if (response.status === 404) throw new Error(`No active Spotify Connect device was found. Open Spotify on a device and try again.${suffix}`);
    if (response.status === 429) throw new Error(`Spotify rate limit. Retry in ${response.headers.get("Retry-After") || "a few"} seconds.${suffix}`);
    throw new Error(`Spotify request failed (${response.status}).${suffix}`);
  }
  const responseText = await response.text();
  if (!responseText) return { data: null, tokens: current, status: response.status };
  try {
    return { data: JSON.parse(responseText), tokens: current, status: response.status };
  } catch {
    // Successful playback endpoints can return an empty or non-JSON body.
    // Never surface raw response text: an upstream response could contain credentials.
    return { data: null, tokens: current, status: response.status };
  }
}

export async function toggleSavedTrack(
  trackId: string,
  tokens: Tokens,
): Promise<{ tokens: Tokens; isSaved: boolean }> {
  if (!/^[A-Za-z0-9]{22}$/.test(trackId)) throw new Error("Spotify returned an invalid track ID.");
  const uri = `spotify:track:${trackId}`;
  const encodedUri = encodeURIComponent(uri);
  const checked = await spotifyRequest(`/me/library/contains?uris=${encodedUri}`, tokens);
  if (checked.status !== 200 || !Array.isArray(checked.data) || typeof checked.data[0] !== "boolean") {
    throw new Error(`Could not verify Liked Songs (HTTP ${checked.status}).`);
  }

  const expected = !checked.data[0];
  const saved = await spotifyRequest(`/me/library?uris=${encodedUri}`, checked.tokens, expected ? "PUT" : "DELETE");
  if (saved.status !== 200) {
    throw new Error(`Spotify did not confirm the ${expected ? "save" : "removal"} (HTTP ${saved.status}).`);
  }

  const verified = await spotifyRequest(`/me/library/contains?uris=${encodedUri}`, saved.tokens);
  if (verified.status !== 200 || !Array.isArray(verified.data) || typeof verified.data[0] !== "boolean") {
    throw new Error(`Spotify changed the library but verification failed (HTTP ${verified.status}).`);
  }
  if (verified.data[0] !== expected) {
    throw new Error(`Spotify returned HTTP 200, but Liked Songs still reports the track as ${verified.data[0] ? "saved" : "not saved"}.`);
  }
  return { tokens: verified.tokens, isSaved: verified.data[0] };
}

export function parsePlayback(data: any): Track {
  if (!data?.item) return { ...EMPTY_TRACK, device: data?.device?.name || null, device_id: data?.device?.id || null };
  const images = Array.isArray(data.item.album?.images) ? data.item.album.images : [];
  const availableArtwork = images
    .filter((image: any) => typeof image?.url === "string" && typeof image.width === "number")
    .sort((a: any, b: any) => a.width - b.width);
  const deviceArtwork = availableArtwork.find((image: any) => image.width >= 96)
    || availableArtwork[availableArtwork.length - 1]
    || images.find((image: any) => typeof image?.url === "string");
  const displayArtwork = availableArtwork.find((image: any) => image.width >= 240) || availableArtwork.at(-1) || deviceArtwork;
  return {
    id: data.item.type === "track" && typeof data.item.id === "string" ? data.item.id : null,
    title: data.item.name,
    artist: (data.item.artists || []).map((artist: any) => artist.name).join(", "),
    album: data.item.album?.name || "",
    artwork_url: deviceArtwork?.url || "",
    display_artwork_url: displayArtwork?.url || "",
    progress_ms: data.progress_ms || 0,
    duration_ms: data.item.duration_ms || 0,
    playing: !!data.is_playing,
    volume: data.device?.volume_percent ?? 50,
    device: data.device?.name || null,
    device_id: data.device?.id || null,
    shuffle: !!data.shuffle_state,
    repeat: data.repeat_state || "off",
  };
}
