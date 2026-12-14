function normalize(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

export function parseSyncedLyrics(value) {
  if (typeof value !== "string") return [];
  const lines = [];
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

function titleMatches(left, right) {
  const a = normalize(left);
  const b = normalize(right);
  if (!a || !b) return false;
  if (a === b) return true;
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  // Spotify and LRCLIB often differ only by a release/version subtitle.
  return shorter.length >= 8 && longer.startsWith(shorter);
}

export function rankLyricsCandidates(records, track, artist, album, durationMs) {
  if (!Array.isArray(records)) return [];
  const artists = String(artist || "").split(/[,;]|\s+&\s+/).map(normalize).filter(Boolean);
  const expectedAlbum = normalize(album);
  const expectedDuration = Number(durationMs) > 0 ? Number(durationMs) / 1000 : 0;

  return records
    .filter((record) => {
      if (!record || typeof record !== "object") return false;
      const candidateArtist = normalize(record.artistName);
      const candidateDuration = Number(record.duration);
      const durationMatches = !expectedDuration || !Number.isFinite(candidateDuration)
        || Math.abs(candidateDuration - expectedDuration) <= 3;
      const albumMatches = Boolean(expectedAlbum && normalize(record.albumName) === expectedAlbum);
      const titleMatchesExact = normalize(record.trackName || record.name) === normalize(track);
      const hasDurationOrAlbum = !expectedDuration || (Number.isFinite(candidateDuration)
        ? Math.abs(candidateDuration - expectedDuration) <= 3
        : albumMatches);
      return artists.includes(candidateArtist)
        && titleMatches(track, record.trackName || record.name)
        && durationMatches
        && (hasDurationOrAlbum || titleMatchesExact && albumMatches);
    })
    .sort((a, b) => {
      const score = (record) => {
        const duration = Number(record.duration);
        const durationDelta = expectedDuration && Number.isFinite(duration)
          ? Math.abs(duration - expectedDuration)
          : 99;
        return [
          normalize(record.trackName || record.name) === normalize(track) ? 0 : 1,
          expectedAlbum && normalize(record.albumName) === expectedAlbum ? 0 : 1,
          durationDelta,
        ];
      };
      const left = score(a);
      const right = score(b);
      for (let i = 0; i < left.length; i += 1) {
        if (left[i] !== right[i]) return left[i] - right[i];
      }
      return 0;
    });
}

export function plainLyricsLines(value) {
  return typeof value === "string"
    ? value.split(/\r?\n/).map((text) => text.trim()).filter(Boolean).map((text) => ({ time_ms: 0, text }))
    : [];
}
