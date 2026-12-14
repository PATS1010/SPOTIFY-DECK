import sharp from "sharp";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const maxSourceBytes = 2 * 1024 * 1024;
const artworkSize = 64;

function isAllowedImageUrl(value: string) {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    const isSpotifyCdn = host === "scdn.co" || host.endsWith(".scdn.co") ||
      host === "spotifycdn.com" || host.endsWith(".spotifycdn.com");
    return url.protocol === "https:" && isSpotifyCdn;
  } catch {
    return false;
  }
}

async function downloadSpotifyImage(initialUrl: string) {
  let url = initialUrl;
  for (let redirects = 0; redirects <= 3; redirects++) {
    if (!isAllowedImageUrl(url)) throw new Error("Unsupported artwork host.");
    const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(8000) });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location || redirects === 3) throw new Error("Artwork redirect limit reached.");
      url = new URL(location, url).toString();
      continue;
    }
    if (!response.ok) throw new Error(`Artwork provider returned ${response.status}.`);
    const contentType = response.headers.get("content-type") || "";
    const normalizedType = contentType.toLowerCase();
    if (normalizedType && !normalizedType.startsWith("image/") && normalizedType !== "application/octet-stream") {
      throw new Error("Artwork response was not an image.");
    }
    const declaredSize = Number(response.headers.get("content-length"));
    if (declaredSize > maxSourceBytes) throw new Error("Artwork source is too large.");
    const source = Buffer.from(await response.arrayBuffer());
    if (source.length > maxSourceBytes) throw new Error("Artwork source is too large.");
    return source;
  }
  throw new Error("Artwork redirect limit reached.");
}

export async function GET(request: Request) {
  const sourceUrl = new URL(request.url).searchParams.get("url");
  if (!sourceUrl || !isAllowedImageUrl(sourceUrl)) {
    return new Response("Invalid artwork URL.", { status: 400 });
  }

  try {
    const source = await downloadSpotifyImage(sourceUrl);
    const jpeg = await sharp(source, { limitInputPixels: 1_000_000 })
      .rotate()
      .resize(artworkSize, artworkSize, { fit: "cover", position: "centre" })
      .jpeg({ quality: 18, chromaSubsampling: "4:2:0", mozjpeg: true, progressive: false })
      .toBuffer();

    return new Response(new Uint8Array(jpeg), {
      headers: {
        "Content-Type": "image/jpeg",
        "Content-Length": String(jpeg.length),
        "Cache-Control": "public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    console.warn("[artwork] conversion failed", error instanceof Error ? error.message : "Unknown error");
    return new Response("Artwork could not be processed.", { status: 502 });
  }
}
