import type { LyricLine } from "@/types/mqtt";

type LrclibRecord = {
  plainLyrics?: string | null;
  syncedLyrics?: string | null;
  instrumental?: boolean;
};

export type LyricsResult = { lines: LyricLine[]; synced: boolean };

function parseSyncedLyrics(value: string): LyricLine[] {
  const lines: LyricLine[] = [];
  for (const rawLine of value.split(/\r?\n/)) {
    const timestamps = [...rawLine.matchAll(/\[(\d{2}):(\d{2})(?:\.(\d{1,3}))?\]/g)];
    const text = rawLine.replace(/(?:\[\d{2}:\d{2}(?:\.\d{1,3})?\])+/, "").trim();
    if (!text) continue;
    for (const timestamp of timestamps) {
      const fraction = (timestamp[3] || "").padEnd(3, "0");
      lines.push({
        time_ms: Number(timestamp[1]) * 60_000 + Number(timestamp[2]) * 1_000 + Number(fraction || 0),
        text,
      });
    }
  }
  return lines.sort((a, b) => a.time_ms - b.time_ms);
}

export async function getLyrics(
  track: string,
  artist: string,
  album: string,
  durationMs: number,
): Promise<LyricsResult> {
  if (!track || !artist) return { lines: [], synced: false };
  const params = new URLSearchParams({ track_name: track, artist_name: artist });
  if (album) params.set("album_name", album);
  if (durationMs > 0) params.set("duration", String(Math.round(durationMs / 1_000)));

  const response = await fetch(`https://lrclib.net/api/get?${params}`, {
    headers: { "Lrclib-Client": "Spotify Deck Pro/1.0.0 (https://my-esp32-spotify-deck.vercel.app)" },
  });
  if (response.status === 404) return { lines: [], synced: false };
  if (!response.ok) throw new Error(`Lyrics provider request failed (${response.status})`);

  const record = await response.json() as LrclibRecord;
  if (record.instrumental) return { lines: [], synced: false };
  if (record.syncedLyrics) {
    const lines = parseSyncedLyrics(record.syncedLyrics);
    if (lines.length) return { lines, synced: true };
  }
  const plain = record.plainLyrics?.split(/\r?\n/).map((text) => text.trim()).filter(Boolean) || [];
  return { lines: plain.map((text) => ({ time_ms: 0, text })), synced: false };
}
