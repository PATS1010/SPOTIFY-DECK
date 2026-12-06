import type { Track } from "@/types/spotify";
import { EMPTY_TRACK } from "@/types/spotify";
import type { Tokens } from "@/lib/spotify-auth";

type SpotifyErrorBody = { error?: { message?: string } | string };

export async function spotifyRequest(
  path: string,
  tokens: Tokens,
  method = "GET",
  body?: unknown,
): Promise<{ data: any; tokens: Tokens }> {
  let current = tokens;
  if (current.expires_at < Date.now() + 30_000 && current.refresh_token) {
    const { refreshTokens } = await import("@/lib/spotify-auth");
    current = await refreshTokens(current.refresh_token);
  }

  const send = () => fetch(`https://api.spotify.com/v1${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${current.access_token}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  let response = await send();
  if (response.status === 401 && current.refresh_token) {
    const { refreshTokens } = await import("@/lib/spotify-auth");
    current = await refreshTokens(current.refresh_token);
    response = await send();
  }
  if (response.status === 204) return { data: null, tokens: current };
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
      if (path.startsWith("/me/library") || path === "/me/player/currently-playing") {
        throw new Error(`Spotify authorization required. Sign out and reconnect to grant the required Spotify permissions.${suffix}`);
      }
      throw new Error(`Spotify denied this playback command. Check Premium eligibility and account permissions.${suffix}`);
    }
    if (response.status === 404) throw new Error(`No active Spotify Connect device was found. Open Spotify on a device and try again.${suffix}`);
    if (response.status === 429) throw new Error(`Spotify rate limit. Retry in ${response.headers.get("Retry-After") || "a few"} seconds.${suffix}`);
    throw new Error(`Spotify request failed (${response.status}).${suffix}`);
  }
  const responseText = await response.text();
  if (!responseText) return { data: null, tokens: current };
  try {
    return { data: JSON.parse(responseText), tokens: current };
  } catch {
    // Successful playback endpoints can return an empty or non-JSON body.
    // Never surface raw response text: an upstream response could contain credentials.
    return { data: null, tokens: current };
  }
}

export function parsePlayback(data: any): Track {
  if (!data?.item) return { ...EMPTY_TRACK, device: data?.device?.name || null, device_id: data?.device?.id || null };
  return {
    id: data.item.type === "track" && typeof data.item.id === "string" ? data.item.id : null,
    title: data.item.name,
    artist: (data.item.artists || []).map((artist: any) => artist.name).join(", "),
    album: data.item.album?.name || "",
    artwork_url: data.item.album?.images?.[0]?.url || "",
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
