import type { LyricLine } from "@/types/mqtt";
import { parseSyncedLyrics, plainLyricsLines, rankLyricsCandidates } from "@/lib/lyrics-matching.mjs";

type LrclibRecord = {
  trackName?: string;
  name?: string;
  artistName?: string;
  albumName?: string;
  duration?: number;
  plainLyrics?: string | null;
  syncedLyrics?: string | null;
  instrumental?: boolean;
};

export type LyricsResult = { lines: LyricLine[]; synced: boolean };

const emptyLyrics: LyricsResult = { lines: [], synced: false };
const clientHeaders = { "Lrclib-Client": "Spotify Deck Pro/1.0.0 (https://my-esp32-spotify-deck.vercel.app)" };

// Keep results for the lifetime of the page so returning to a recent track is instant.
const lyricsCache = new Map<string, LyricsResult>();
const lyricsRequests = new Map<string, Promise<LyricsResult>>();

function asSyncedLyrics(record: LrclibRecord | null): LyricsResult | null {
  if (!record || record.instrumental || !record.syncedLyrics) return null;
  const lines = parseSyncedLyrics(record.syncedLyrics);
  return lines.length ? { lines, synced: true } : null;
}

function asPlainLyrics(record: LrclibRecord | null): LyricsResult | null {
  if (!record || record.instrumental) return null;
  const lines = plainLyricsLines(record.plainLyrics);
  return lines.length ? { lines, synced: false } : null;
}

export async function getLyrics(
  track: string,
  artist: string,
  album: string,
  durationMs: number,
): Promise<LyricsResult> {
  if (!track || !artist) return emptyLyrics;
  const params = new URLSearchParams({ track_name: track, artist_name: artist });
  if (album) params.set("album_name", album);
  if (durationMs > 0) params.set("duration", String(Math.round(durationMs / 1_000)));

  const key = params.toString();
  const cached = lyricsCache.get(key);
  if (cached) return cached;
  const pending = lyricsRequests.get(key);
  if (pending) return pending;

  const request = (async (): Promise<LyricsResult> => {
    const exactResponse = await fetch(`https://lrclib.net/api/get?${params}`, {
      headers: clientHeaders,
      signal: AbortSignal.timeout(8000),
    });
    let exactRecord: LrclibRecord | null = null;
    if (exactResponse.ok) exactRecord = await exactResponse.json() as LrclibRecord;
    else if (exactResponse.status !== 404) throw new Error(`Lyrics provider request failed (${exactResponse.status})`);

    if (exactRecord?.instrumental) return emptyLyrics;
    const exactSynced = asSyncedLyrics(exactRecord);
    if (exactSynced) return exactSynced;
    const plainFallback = asPlainLyrics(exactRecord);

    // /api/get may select a plain-lyrics edition even when a timed edition for
    // the same recording exists. Search and require a close metadata/duration match.
    const searchParams = new URLSearchParams({ track_name: track, artist_name: artist });
    let searchResponse: Response;
    try {
      searchResponse = await fetch(`https://lrclib.net/api/search?${searchParams}`, {
        headers: clientHeaders,
        signal: AbortSignal.timeout(8000),
      });
    } catch {
      return plainFallback || emptyLyrics;
    }
    if (!searchResponse.ok) return plainFallback || emptyLyrics;

    const records = await searchResponse.json() as LrclibRecord[];
    const candidates = rankLyricsCandidates(records, track, artist, album, durationMs);
    for (const candidate of candidates) {
      const synced = asSyncedLyrics(candidate);
      if (synced) return synced;
    }
    return plainFallback || candidates.map(asPlainLyrics).find(Boolean) || emptyLyrics;
  })().then((result) => {
    if (lyricsCache.size >= 100) {
      const oldest = lyricsCache.keys().next().value;
      if (oldest) lyricsCache.delete(oldest);
    }
    lyricsCache.set(key, result);
    return result;
  }).finally(() => lyricsRequests.delete(key));
  lyricsRequests.set(key, request);
  return request;
}
