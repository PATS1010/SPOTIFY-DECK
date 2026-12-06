import type { Config } from "tailwindcss";
const config: Config = { content: ["./app/**/*.{ts,tsx}", "./components/**/*.{ts,tsx}"], theme: { extend: { colors: { ink: "#080a09", panel: "#111513", green: "#1ed760" } } }, plugins: [] };
export default config;
