# Binedon MovieBox Test

A responsive test website that uses TMDB for catalog metadata and the MovieBox API flow identified in the supplied NETIPTV APK. Korean Drama (K-Drama) has its own category and is populated from TMDB TV titles whose original language is Korean (`ko`).

## Features

- TMDB search for movies and TV series
- Trending, Movies, Series, K-Drama, Korean Movies, C-Drama, Bollywood, Hollywood and Anime categories
- MovieBox title search with year/type matching hints
- MovieBox stream resolution with quality selection
- TV season and episode selection
- Subtitle track selection when the upstream response supplies captions
- HLS, DASH and MP4 playback support
- API credentials remain on the Worker server; they are not sent to browser JavaScript

## Run locally

1. Install Node.js 20 or newer.
2. Open this folder in a terminal.
3. Install dependencies:

   ```bash
   npm install
   ```

4. The `.dev.vars` file is included for local testing. It contains the TMDB API key provided for this project. Keep it private and do not upload it to GitHub.
5. Start the local site:

   ```bash
   npm run dev
   ```

6. Open the local URL printed by Wrangler, usually `http://localhost:8787`.

### Test on your Android phone over the same Wi-Fi

1. On the PC, run:

   ```bash
   npm run dev -- --ip 0.0.0.0
   ```

2. Find the PC's local IPv4 address (for example, `192.168.0.10`).
3. On the phone, open `http://PC-IP:8787` while both devices are on the same Wi-Fi. Replace `PC-IP` with the actual PC address.

## Deploy to Cloudflare Workers

1. Sign in:

   ```bash
   npx wrangler login
   ```

2. Add the TMDB key as a Cloudflare secret (recommended for deployment):

   ```bash
   npx wrangler secret put TMDB_API_KEY
   ```

   Paste the key when prompted. Do not place it in `public/` or in frontend JavaScript.

3. Deploy:

   ```bash
   npm run deploy
   ```

## Notes

- The MovieBox endpoints are undocumented upstream endpoints and may change, throttle, or reject requests. This test app does not bypass DRM or paid access controls.
- The supplied APK uses multiple MovieBox API hosts and an optional gateway fallback. This test project uses the direct guest-token/search/play flow and the gateway endpoints found in that APK for season metadata and stream fallback.
- The included `.dev.vars` is a local-only secret file and is excluded by `.gitignore`. Do not share the ZIP or commit this file. The screenshot also exposed the TMDB Read Access Token; this test build does not use that token. Rotate exposed TMDB credentials before public production use.
- If a source is unavailable, the website will show the API error rather than inventing a playable link.
- Use the service only for content you are authorized to access.
