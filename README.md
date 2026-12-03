# PRO CHAT — Render deployment

## Included
- Fixed SSE disconnect/session bug (uses the SSE response `close` event).
- Signed long-lived session tokens (180 days) that survive app restarts if `SESSION_SECRET` stays unchanged.
- New nicknames do not receive messages from before they joined. Reconnecting users can see messages from their own join period while they remain in the in-memory history.
- Image upload (15 MB) and video upload (100 MB). GIFs can be uploaded too.
- Black message bubbles for everyone.
- Screen sharing with 480p / 720p / **1080p**, 30/60 FPS selection and optional screen audio.
- `/health` endpoint for Render.

### New in this version
- **+ menu** next to the message box: *Upload from PC*, *Screen Share*, *Start Call*. The old screen-share bar at the top is gone.
- **Screen Share settings** open from the + menu (or from the call controls): quality 480p / 720p / 1080p, 30 / 60 FPS, and Share sound.
- **Voice calls**: Start Call puts a call panel at the top with each person's picture and name under it. Everyone else sees *Join call*; people already in the call see *Leave*. When the last person leaves, the call ends.
  - Mute, Deafen, Share screen and Leave buttons in the panel (like Discord).
  - A green ring shows who is speaking.
  - Right-click a person (or long-press on a phone) to set their volume from 0% to 200%, or mute them just for you. It is remembered per browser.
  - Up to 8 people per call.
- **Emoji picker** with search, categories and recently used. Messages that contain only emoji show large.
- **GIF picker** with **GIPHY** and **Klipy** search (combined in an *All* tab), plus *Paste link* for GIF links from GIPHY, Klipy or Imgur.
- Video seeking and playback on Safari / iPhone (the server now supports byte ranges).

## Deploy on Render
1. Upload this project to a GitHub repository.
2. In Render, choose **New → Blueprint** and select the repository (or create a Node Web Service manually).
3. Use a **paid web service** if you need it to stay running without idle spin-down.
4. Attach a persistent disk mounted at `/var/data` (1 GB to start). Set `UPLOAD_DIR=/var/data/uploads`.
5. Set `SESSION_SECRET` to a long random secret and keep it unchanged between deploys. If you change it, existing sessions become invalid.
6. Deploy. Render supplies `PORT` automatically.

`render.yaml` is a starter Blueprint. Review the selected plan and disk size in Render before applying it. Render persistent disks and always-on compute are paid features.

## Turn on GIF search (2 minutes, free)
GIF search needs an API key from at least one provider. Add the key as an environment variable in Render (**Environment** tab), then redeploy.

| Source | Variable | Get a key |
|---|---|---|
| GIPHY | `GIPHY_API_KEY` | developers.giphy.com → Create an App → API |
| Klipy | `KLIPY_API_KEY` | klipy.com → API / partner dashboard |

Add one or both. If both are set, the picker shows an **All** tab that mixes them. Without a key the GIF button still works for *Paste link* and for uploading a GIF file.

Tenor is not included: Google shut down the Tenor API on 30 June 2026.

## Make voice calls work on every network (optional)
Calls and screen sharing are peer-to-peer WebRTC and use free public STUN servers. That connects most people, but some mobile and office networks need a TURN relay. If someone cannot hear others, add a TURN service (for example a Metered, Twilio or self-hosted coturn account) and set:

- `TURN_URLS` — comma-separated, e.g. `turn:global.relay.example.com:80,turns:global.relay.example.com:443`
- `TURN_USERNAME`
- `TURN_CREDENTIAL`

The page picks these up automatically from `/ice`.

## Voice call troubleshooting
- **No microphone prompt / "Microphone is blocked":** click the lock icon next to the site address, set Microphone to Allow, then press **Retry** in the call panel. You stay in the call; no need to leave.
- **Nobody can hear anyone:** both people must allow the microphone, and the page must be on https (Render gives you this). Open the site in Chrome, Edge, Firefox or Safari, not inside another app's built-in browser.
- **A name shows "connecting…" or "no audio":** the two networks cannot connect directly. Add a TURN relay (see above) and redeploy.
- **Green ring:** a green outline appears around anyone who is talking, in the call panel, next to their chat messages, and around your own picture in the header.
- Keep your `.env` file private. It is listed in `.gitignore`; do not upload it to GitHub. Put the same values in Render's Environment tab.

## Important limits / honest notes
- A Node process cannot force Render Free to stay awake. Render Free web services spin down after 15 minutes without inbound traffic, and their local filesystem is ephemeral. Use paid compute + persistent disk for 24/7 operation and durable uploads.
- Chat messages, call state and online-user state are in memory. They are not a permanent database and will reset on a server restart/redeploy. Uploaded media survives when the persistent disk is mounted correctly.
- The screen-share and call implementations use peer-to-peer WebRTC (mesh). Each person in a call connects to everyone else, so calls are capped at 8 people. 1080p / 60 FPS screen sharing needs roughly 5–8 Mbps of upload for **each viewer**; use 720p or 480p for bigger audiences or slower connections.
- Only one person can share their screen at a time. If someone else starts sharing, the previous share stops.
- Screen audio capture is browser/OS dependent. In many browsers, audio is available only when sharing a browser tab or supported window. The app requests audio when the toggle is on, but the browser's share picker decides what can actually be captured.
- Voice calls need microphone permission. If it is blocked, the person joins as a listener.
- WebRTC (calls and screen sharing) requires HTTPS or localhost. Render's public service URL uses HTTPS.
- GIF search results come from GIPHY / Klipy through the server, so API keys are never exposed in the browser.
- Run one Render instance only. The in-memory signalling/user list is not shared between multiple instances.

## Run locally
```bash
npm start
```
Open http://localhost:3000. Optional: `GIPHY_API_KEY=... KLIPY_API_KEY=... npm start`.
