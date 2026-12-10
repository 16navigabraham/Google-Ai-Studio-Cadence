# Cadence

**A 4-lane rhythm tile arcade game that plays your own Spotify music.**

Pick a track from your library, top tracks or playlists, and tap the tiles as they fall in time with the song. A fun side project, built with [Google AI Studio](https://aistudio.google.com).

| | |
|---|---|
| What it is | A browser rhythm game: 4 lanes, falling tiles, scoring, 3 difficulties |
| Music | Your Spotify library, top tracks, recently played and playlists |
| Stack | React 19, Vite, Tailwind CSS 4, Express, TypeScript, Spotify Web API |
| Needs | A Spotify account (Premium for in-browser playback) and your own Spotify developer app |
| Status | A hobby project. One person, no automated tests |
| Built with | Google AI Studio. The game itself does not call any AI model |

---

## How to play

- **Keyboard:** `D` `F` `J` `K` or the arrow keys, one per lane, from left to right.
- **Touch (tap tiles):** on a phone the tiles are tall and fill their lane, and you tap the tile itself. Tap it as it crosses the middle for a Perfect, or earlier on the tile for a Good. Tapping empty space does nothing. Long (hold) tiles can be pressed anywhere along their length, and you keep your finger down until the end. Pairs need two fingers. Several fingers at once work. This mode is on by default on touch screens, and the **Keys / Tap tiles** switch on the title screen changes it (your choice is remembered on that device).
- **Pause:** `Space` or `Esc`. On a phone, if the Spotify app has gone to sleep while paused, Resume keeps the game paused and offers **Open Spotify** or **Continue without music** instead of running silently. **Start the selected track:** `Enter` on the title screen.
- **Tile looks:** the three tile kinds are easy to tell apart. A plain tap tile has a breathing ring, a long hold tile has a solid dot with arrows flowing down its body (keep your finger down), and a pair is two tiles joined by a glowing bar with double rings (two fingers). The track pulses with the beat, stars drift behind it, the rails glow brighter as your combo grows, hits send out a ripple, and every 10th combo bursts with colour.
- **Difficulty:** easy, normal or hard (shown as Chill, Groove and Hyper). **Tile speed:** 0.75x up to 2x, and on top of that the tiles fall a little faster for fast songs and slower for slow ones (neutral at 110 BPM), so the speed follows the song's feel.
- **Settings** are folded into one line on phones so your tracks are near the top. Tap it to change difficulty, speed, controls, the timing offset, the Spotify device and your account.
- **Judgements:** Perfect, Great, Good or Miss, with a score and a result screen at the end.
- **Best scores** are saved per track in your browser (`localStorage`), so they stay on the device you play on.

## How it works

1. **Sign in with Spotify.** The server runs the OAuth flow, keeps the tokens in cookies, and calls the Spotify Web API for your profile, library, playlists, search and playback state. Your Spotify client secret never reaches the browser.
2. **Build a note chart.** The game makes the chart from the track in [`src/lib/beatmap.ts`](src/lib/beatmap.ts). It uses the track's tempo (BPM) when Spotify provides it. Otherwise it falls back to a deterministic chart made from the track ID with a seeded random generator, so the same song always gives the same notes.
3. **Play the music.** The game picks one of four modes in [`src/App.tsx`](src/App.tsx), depending on what the device and your account can do:

| Mode | Used when |
|---|---|
| `spotify_sdk` | The song plays in this browser through the Spotify Web Playback SDK |
| `live_spotify_sync` | The song plays on another Spotify device, and the game follows its position |
| `preview_audio` | A short preview clip is available |
| `silent_timer` | Nothing else works: the notes run on a timer without music |

## Run it yourself

Needs [Bun](https://bun.sh) and a Spotify account. (`npm install` fails on this project because of a dependency version conflict, so use Bun.)

1. Create an app at the [Spotify developer dashboard](https://developer.spotify.com/dashboard). Add the redirect URI `<APP_URL>/auth/callback` (for local use, `http://localhost:3000/auth/callback`).
2. Copy `.env.example` to `.env` and fill in `APP_URL`, `SPOTIFY_CLIENT_ID` and `SPOTIFY_CLIENT_SECRET`. Never commit `.env`.
3. Install and start:

```bash
bun install
bun run dev        # http://localhost:3000
```

Production build: `bun run build`, then `bun run start`. The server reads `PORT` (default 3000).

Spotify permissions the app asks for: your profile and email, top tracks, saved library, recently played, playlists, streaming, and reading and controlling playback.

## Host it on your own server (Docker and Caddy)

This is how to get one public HTTPS address that works on your PC and your phone. Sign in with the same Spotify account on each device (one sign-in per device).

1. **DNS:** add an `A` record for `cadence.<your-domain>` that points to your server.
2. **Caddy:** add a `cadence.{$DOMAIN}` block that forwards to `cadence:3000` (an example is in the Abrahamnavig-claude-tools repo's `deploy/Caddyfile`). Caddy gets the HTTPS certificate by itself.
3. **Spotify dashboard:** add the redirect URI `https://cadence.<your-domain>/auth/callback`. While the app is in development mode, add your Spotify account under User Management.
4. **On the server:**

```bash
docker network create edge          # once; skip if it already exists
git clone https://github.com/16navigabraham/Google-Ai-Studio-Cadence.git && cd Google-Ai-Studio-Cadence
cp .env.example .env && nano .env   # APP_URL=https://cadence.<your-domain>, plus your Spotify client ID and secret
docker compose up -d --build
```

To update later: `git pull && docker compose up -d --build`. The container is limited to 256 MB and is only reachable through Caddy.

## Using it on an iPhone

It is a normal web page, so it opens in Safari, and the tap-tiles mode is on by default on touch screens.

- **The music plays in the Spotify app, not in the page.** Spotify's browser player does not work on iOS, so on phones and tablets the game never uses it. Open the Spotify app, play any song for a second, then start a track in Cadence. The game tells the Spotify app to play it, follows its position, and keeps the tiles in time.
- **If the Spotify app is not awake,** the game stops and shows "Open the Spotify app first", with **Open Spotify**, **Try again** and **Play without music** buttons, instead of running silently.
- **Spotify Premium is needed** for the game to start playback on your phone.
- **It needs a public HTTPS address,** with that address added to the Spotify app's redirect URIs.
- **Timing:** if the tiles feel early or late, use the **Offset** setting on the title screen.
- **Add to Home Screen** works from Safari's share sheet, but there is no web app manifest or offline support yet, so it behaves like a bookmark, not a full app.

On a computer, if no Spotify app is open, the game falls back to playing in the browser tab.

## Limits

- **Tempo data may be missing.** Spotify has restricted its audio-features data for some apps. When the tempo is missing, the notes follow a repeatable pattern, not the real beat of the song.
- **Spotify developer apps start in development mode**, which limits who can sign in. Check Spotify's current rules before sharing the game.
- **Premium is needed for playback control.** Without it, the game cannot play or control tracks, and the server reports `PREMIUM_REQUIRED`.
- **No tests and one very large file.** `src/App.tsx` is about 2,700 lines, and the project has no automated tests.
- **Best scores live in the browser**, not on a server, so they do not follow you between devices.

## Repository layout

```text
server.ts            Express server: Spotify OAuth, library, playlists, search, playback
server/              OAuth helpers (redirect address and cookies)
src/App.tsx          The game shell: screens, track picker, playback modes, scoring flow
src/components/      Rhythm canvas (lanes, notes, input), logo, Spotify connect button
src/lib/             Beat chart, audio engine, Spotify player wrapper
src/types/           Shared types
```

## Credits

Built with Google AI Studio, React, Vite, Tailwind CSS, Express and the Spotify Web API and Web Playback SDK. Not affiliated with or endorsed by Spotify.
