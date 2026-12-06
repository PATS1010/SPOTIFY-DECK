"use client";

import { getSpotifyRedirectUri } from "@/lib/spotify-auth";
import { useEffect, useState } from "react";

export default function OAuthRedirectDiagnostic() {
  const [redirectUri, setRedirectUri] = useState("");

  useEffect(() => {
    try {
      setRedirectUri(getSpotifyRedirectUri());
    } catch (error) {
      setRedirectUri(error instanceof Error ? error.message : "Spotify sign-in is unavailable on this domain.");
    }
  }, []);

  return (
    <aside className="fixed bottom-3 left-3 z-50 max-w-[calc(100vw-1.5rem)] rounded-lg border border-white/10 bg-[#111513]/95 px-3 py-2 text-[10px] text-white/50 shadow-lg">
      Spotify redirect_uri: <code className="break-all text-white/75">{redirectUri || "Resolving…"}</code>
    </aside>
  );
}
