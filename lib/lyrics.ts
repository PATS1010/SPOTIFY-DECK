import type { LyricLine } from "@/types/mqtt";
/** Optional provider adapter. Spotify itself does not expose synchronized lyrics. */
export async function getLyrics(_track:string,_artist:string):Promise<LyricLine[]>{return [];}
