import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = { title: "Spotify Deck Pro", description: "Your Spotify playback, connected to your ESP32 deck." };
export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) { return <html lang="en"><body>{children}</body></html>; }
