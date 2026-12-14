# Spotify Deck Pro

A Next.js dashboard that controls Spotify and exchanges playback state, button events, and configuration with ESP32 device `001` over EMQX Cloud MQTT/WSS. Spotify access tokens are kept in memory for the browser session; no client secret or administrator MQTT credential belongs in this app.

## Requirements

- Node.js 20 or newer and npm
- Spotify account (Spotify Premium is required for playback control)
- Spotify Developer app
- EMQX Cloud deployment with secure WebSocket listener and restricted MQTT user
- ESP32-S3 Mini firmware configured for the topics below

## Install and run

```bash
npm install
Copy-Item .env.example .env.local
npm run dev
```

Open http://127.0.0.1:3000. Update `.env.local` first. The production build command is `npm run build`; start a built app with `npm start`.

## Spotify setup

1. Create an app in the [Spotify Developer Dashboard](https://developer.spotify.com/dashboard).
2. Add the redirect URI exactly as `https://my-esp32-spotify-deck.vercel.app` for production. For local development, also add `http://127.0.0.1:3000` and open the app at that address. Spotify requires explicit loopback IPs for local HTTP redirects.
3. Copy the Client ID to `NEXT_PUBLIC_SPOTIFY_CLIENT_ID`.
4. Sign in from the dashboard. Authorization Code with PKCE uses a random verifier and validated state; no Spotify client secret is used. Production sign-in uses `https://my-esp32-spotify-deck.vercel.app` exactly; alternate HTTPS domains are redirected to that canonical site before PKCE begins. Local development uses the current loopback origin. Add the production URI exactly in the Spotify Developer Dashboard. The app shows the active redirect URI at the bottom of the page.

Playback controls and the Like/Unlike action request `user-read-playback-state`, `user-read-currently-playing`, `user-modify-playback-state`, `user-library-read`, and `user-library-modify` during login. If an existing Spotify session predates the library scopes, sign out and connect again to grant them. Refresh tokens are held in memory and refreshed when supported; refreshing the page requires signing in again. Spotify may return no active device, restrict playback operations to Premium accounts, or rate-limit requests. Open Spotify on a device and select it as the active Spotify Connect device.

## EMQX setup

Create a deployment in EMQX Cloud and enable its WSS listener. This project connects the browser to `wss://r10120a0.ala.asia-southeast1.emqxsl.com:8084/mqtt`; the ESP32 should use MQTTS on port `8883` and validate the broker certificate.

Create separate users and credentials for browser and ESP32. The browser password is necessarily visible in downloaded browser code, so use a dedicated low-privilege account. Never use the EMQX administrator account. Apply ACLs equivalent to:

| Client | Allow | Topics |
| --- | --- | --- |
| Browser | Subscribe | `spotifydeck/001/buttons`, `spotifydeck/001/status`, `spotifydeck/001/nowplaying` |
| Browser | Publish | `spotifydeck/001/control`, `spotifydeck/001/config`, `spotifydeck/001/sync`, `spotifydeck/001/nowplaying` |
| ESP32 | Subscribe | `spotifydeck/001/control`, `spotifydeck/001/nowplaying`, `spotifydeck/001/config` |
| ESP32 | Publish | `spotifydeck/001/buttons`, `spotifydeck/001/status` |
| Background sync worker | Publish / Subscribe | `spotifydeck/001/nowplaying` / `spotifydeck/001/sync` |

Deny all other topics. MQTT account ACLs and listener configuration are managed in EMQX; the app does not create broker users or permissions. The browser MQTT username and password are delivered to every site visitor. Create a separate low-privilege browser user with only the ACL permissions above; never use an administrator or ESP32 credential in the browser. The worker user must subscribe to `spotifydeck/001/sync` as well as publish `spotifydeck/001/nowplaying`.

## Environment variables

Copy `.env.example` to `.env.local` and fill in:

| Variable | Purpose |
| --- | --- |
| `NEXT_PUBLIC_SPOTIFY_CLIENT_ID` | Spotify app Client ID (public identifier) |
| `NEXT_PUBLIC_MQTT_URL` | Browser WSS URL: `wss://r10120a0.ala.asia-southeast1.emqxsl.com:8084/mqtt` |
| `NEXT_PUBLIC_MQTT_USERNAME` | Dedicated restricted browser MQTT user |
| `NEXT_PUBLIC_MQTT_PASSWORD` | Password for the restricted browser user; visible to visitors |
| `MQTT_PASSWORD` | Server-only; not read by this browser MQTT client |
| `LYRICS_PROVIDER_API_KEY` | Not used; lyrics use the public LRCLIB API |

`NEXT_PUBLIC_*` values are shipped to the browser. `MQTT_PASSWORD` is not available in browser code, and this client does not read it. A direct browser-to-EMQX connection requires a browser-visible password, so `NEXT_PUBLIC_MQTT_PASSWORD` must belong to a dedicated account restricted by broker ACLs. For stronger credential secrecy, replace direct browser MQTT with an authenticated server-side MQTT gateway; do not expose an administrator password. Spotify's Web API does not provide synchronized lyrics. The dashboard and worker first request an exact LRCLIB match, then search LRCLIB for a matching timed version when the exact record only has plain lyrics. Search candidates must match the artist/title and be within three seconds of the Spotify duration. If no timed version exists, the dashboard labels the text as unsynced; it cannot reliably highlight plain lyrics against playback.

## MQTT protocol

Device ID is `001` and topics are defined in `lib/mqtt-topics.ts`.

- Browser subscribes to `spotifydeck/001/buttons`, `spotifydeck/001/status`, and retained `spotifydeck/001/nowplaying` messages so the dashboard restores current playback and lyrics after returning to a hidden tab.
- The browser publishes the current track, album art, progress, and loaded lyrics to retained topic `spotifydeck/001/nowplaying` while the dashboard is open. The background worker publishes the same payload while the dashboard is closed; deploy it for continuous ESP32 playback sync.
- The optional background sync worker polls Spotify every second but only publishes when the track, playback state, lyric line, or other meaningful fields change. It sends progress-only refreshes every five seconds so the TFT can interpolate locally without repeatedly redrawing the screen. Artwork is a cached 64x64 JPEG optimized for fast downloads. It starts the current-track lookup immediately and prefetches lyrics and image conversions for up to three queued tracks, continues while the dashboard is closed, and honors Spotify's `Retry-After` response when rate limited.
- ESP32 publishes button events such as `{"device":"001","action":"play_pause","timestamp":123456,"event_id":"optional-unique-id"}`. Supported actions include `previous`, `play_pause`, `next`, `extra`, `volume`, `volume_up`, `volume_down`, `shuffle`, and `repeat`. `extra` toggles the current track in Liked Songs; `volume` carries a numeric volume value instead of requiring a button timestamp.
- ESP32 potentiometer readings are also published to `spotifydeck/001/buttons` as a numeric 0–100 value, for example `{"device":"001","volume":64}`. The browser also accepts `volume_percent` or `{"device":"001","action":"volume","value":64}`. Values are rounded and clamped before being sent to Spotify. During rapid knob movement, intermediate values are coalesced so the latest setting wins without flooding the Spotify API.
- ESP32 should periodically publish a status object such as `{"device":"001","online":true,"wifi":true,"timestamp":123456}` to `spotifydeck/001/status`.
- Browser mapping payload: `{"device":"001","mapping":{"1":"previous","2":"play_pause","3":"next","4":"volume_up"}}`.
- Playback refresh hint: after a successful dashboard playback command, the browser publishes `{"device":"001","requested_at":1797249600000}` to `spotifydeck/001/sync`. The worker subscribes to this topic and immediately rechecks Spotify; it rate-limits duplicate hints and queues one follow-up if a Spotify read is already in progress.
- Now-playing payload: `{"device":"001","track_id":"spotify-track-id","title":"...","artist":"...","album":"...","playing":true,"progress_ms":45000,"duration_ms":200000,"volume":70,"synced_at":1797249600000,"artwork_url":"https://...","current_lyric":"current timed line","lyrics":[{"time_ms":45000,"text":"one lyric line"}]}`. Clear the device's displayed lyric buffer when `track_id` changes; the web publisher sends an empty lyric list until the new track's lyrics load.

The worker publishes the latest state as a retained MQTT message and polls Spotify once per second. It sends track and lyric changes immediately, suppresses duplicate full-screen updates, and sends a progress heartbeat every five seconds. The dashboard also sends a refresh hint after a successful playback command, so skips and play/pause changes initiated from the site or ESP32 prompt an immediate Spotify read instead of waiting for the next poll. Track changes made in another Spotify app are normally detected within about one second, plus network time. Spotify does not offer playback change push notifications. If Spotify rate limits the app, the worker honors `Retry-After`, so updates may pause for the requested interval. The ESP32 can interpolate its progress display locally between updates using the received `progress_ms` and local receive time.

The browser rejects malformed button events and wrong device IDs, and suppresses repeated event IDs (or repeated timestamp/action pairs) while retaining a bounded history of recent events. Button timestamps should be unique and preferably milliseconds since epoch. Valid device button actions are queued in arrival order so slow Spotify responses do not block MQTT message reception or discard rapid presses. The browser owns the MQTT subscription; Vercel serverless functions do not hold persistent subscriptions. Use an external always-on service if server-side MQTT handling is needed later.

## Test Spotify and MQTT

1. Start the app and choose **Connect Spotify**. Confirm the Spotify consent screen and return to the dashboard. Start playback in Spotify and verify the track, artwork, progress, and device appear.
2. Use playback controls and verify Spotify responds. If playback cannot start, open Spotify on a device and make it active.
3. In EMQX's WebSocket/MQTT client tool, connect using the browser user. Subscribe to the permitted topics and verify `nowplaying` payloads arrive. Publish a valid button event to `spotifydeck/001/buttons` and check the dashboard's last event and Spotify action.
4. Publish a status heartbeat to `spotifydeck/001/status`; the device indicator should turn online. Change one mapping in the dashboard, then inspect the retained config message or have the ESP32 subscribe and apply it.
5. Test malformed payloads, wrong device IDs, reconnect behavior, and denied topics using the appropriately restricted users.

## ESP32 connection notes

Connect the ESP32 to the same EMQX deployment using MQTT over TLS/WSS-compatible transport supported by the firmware's network stack (typically MQTT over TLS/TCP on port 8883, rather than browser WebSocket). Validate the broker certificate; do not disable TLS verification. Use only the ESP32 account and the device ACL above. Subscribe to control, nowplaying, and config; publish button and periodic status JSON. Apply mappings by button number. For display sync, save each received `progress_ms` and local `millis()` value; while `playing`, display `progress_ms + (millis() - receivedAt)` and clamp it to `duration_ms`. This keeps the progress bar moving smoothly between Spotify API polls. Use local receive time for interpolation so device clock drift does not matter. Render `current_lyric` as the single active line; `lyrics` remains an array of separate timed lines for devices that render their own synchronized scroll. `artwork_url` is an HTTPS image URL, not image bytes: the firmware must download it over HTTPS, handle redirects if returned, and decode the JPEG with a TFT-compatible decoder. The `artwork_url` sent to the ESP32 points to the website's image optimizer, which selects the smallest available Spotify image, center-crops it into a cached 64x64 baseline JPEG at quality 18 to reduce download size. The dashboard uses a larger thumbnail for display. The background worker includes LRCLIB lyrics when a match is available.

## Background sync while the dashboard is closed

The browser-only publisher stops when its tab is closed. To keep the ESP32 updated independently, deploy the included `render.yaml` as a persistent Render web service. The service polls Spotify every second and also refreshes immediately when the dashboard signals a successful playback command. It prefetches lyrics for up to three queued tracks, starts looking up lyrics as soon as another track is detected, and publishes the retained now-playing payload to MQTT. Its Spotify refresh token is encrypted on the attached persistent disk. Spotify does not push playback changes to this API, so polling sets the practical refresh bound; Spotify may require a longer wait when rate limiting the app.

Set these Render environment variables. Use a dedicated MQTT account that can publish `spotifydeck/001/nowplaying` and subscribe to `spotifydeck/001/sync`; keep its credentials out of the browser variables.

| Variable | Value |
| --- | --- |
| `SPOTIFY_CLIENT_ID` | The same Spotify app client ID used by the dashboard |
| `SPOTIFY_REDIRECT_URI` | `https://<your-render-service>.onrender.com/spotify/callback` |
| `ARTWORK_PROXY_BASE_URL` | `https://my-esp32-spotify-deck.vercel.app` |
| `MQTT_URL` | Secure MQTT broker URL; the existing WSS URL may be used if enabled for Node clients |
| `MQTT_USERNAME` / `MQTT_PASSWORD` | Dedicated worker MQTT credentials |
| `WORKER_ADMIN_PASSWORD` | A unique password of at least 24 characters for starting Spotify authorization |
| `TOKEN_ENCRYPTION_KEY` | 64 random hex characters, for example generated with `openssl rand -hex 32` |

Add the exact `SPOTIFY_REDIRECT_URI` to the Spotify app's redirect URI allowlist, deploy the service, open its Render URL, enter `WORKER_ADMIN_PASSWORD`, and authorize Spotify once. Generate `TOKEN_ENCRYPTION_KEY` with `openssl rand -hex 32` or `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`. The worker then keeps publishing when the dashboard is closed. A Render persistent service and disk are required; the included Blueprint uses the Starter service plan. The first deployment is not connected until this setup and Spotify authorization are complete.

## GitHub upload

Create an empty GitHub repository, then from this project directory:

```bash
git init
git add .
git commit -m "Build Spotify Deck Pro companion"
git branch -M main
git remote add origin https://github.com/YOUR_USERNAME/YOUR_REPOSITORY.git
git push -u origin main
```

Do not add `.env.local` or credentials to Git. `.gitignore` excludes environment files.

## Vercel deployment

1. Import the GitHub repository into Vercel.
2. Add `NEXT_PUBLIC_SPOTIFY_CLIENT_ID`, `NEXT_PUBLIC_MQTT_URL`, `NEXT_PUBLIC_MQTT_USERNAME`, and the restricted browser user's `NEXT_PUBLIC_MQTT_PASSWORD` in Project Settings → Environment Variables. The server-only `MQTT_PASSWORD` does not authenticate the browser connection. Redeploy after changing variables.
3. Ensure the browser user's EMQX ACLs match the topic permissions above.
4. Deploy. Open the Vercel URL and connect Spotify.

Vercel hosts the web app; Spotify API requests and MQTT WSS communication run from the user's browser. Do not put admin keys in Vercel variables exposed through `NEXT_PUBLIC_`.

## Troubleshooting

- **OAuth redirect mismatch:** the redirect URI in Spotify, `.env.local`/Vercel, and the browser URL must match exactly.
- **MQTT offline / websocket error:** check host, port `8084`, WSS enablement, path, browser username/password, and ACLs. The common path `/mqtt` must be confirmed against your deployment.
- **Dashboard connects but button events are ignored:** publish valid JSON to the exact buttons topic, use `device: "001"`, a recognized action, numeric timestamp, and a new event ID/timestamp.
- **Device remains offline:** publish a periodic status JSON with `online: true` to the exact status topic.
- **No active Spotify device / 404:** open Spotify and start or select playback on a Connect device.
- **403 playback error:** playback controls require Spotify Premium in supported regions/accounts.
- **Lyrics not found:** some tracks have no LRCLIB entry; try another track or check the provider connection.
- **Production settings do not change:** update Vercel environment values and redeploy.
