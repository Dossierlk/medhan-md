# MEDHAN-MD

A personal WhatsApp assistant with AI tools, interactive quick actions, media utilities, and session recovery.

- **AI chat** — automatically reply to ordinary incoming messages using Gemini, with separate short-lived conversation history per chat.
- **TikTok downloader** — download a public TikTok video with `.tt <url>`.
- **AI tools** — `.ai`, `.translate`, and `.summarize` powered by Gemini.
- **Quick menu** — `.menu` shows a WhatsApp quick-action menu with buttons.
- **Utilities** — `.ping`, `.status`, and `.weather <city>`.
- **Stickers** — reply to an image with `.sticker` to convert it to WebP.
- **Image generation** — `.imagine <prompt>` calls your own Cloudflare Worker API.
- **Always-on connection handling** — reconnect after temporary WhatsApp disconnects.
- **Automatic status viewing** — mark incoming WhatsApp Status updates as viewed.

This project uses the unofficial Baileys WhatsApp Web library. It is not affiliated with or endorsed by WhatsApp. Use a separate account if possible, avoid bulk messaging, and understand that unofficial clients may be restricted by WhatsApp.

## Requirements

- Node.js 20 or newer
- A WhatsApp account that you control
- A host that supports a persistent Node.js process and writable persistent storage for session files

## Run locally

```bash
npm install
cp .env.example .env
npm start
```

On Windows PowerShell, use `Copy-Item .env.example .env` instead of `cp`.

The first run prints a QR code. In WhatsApp, open **Settings → Linked devices → Link a device** and scan it. The session is saved in `auth_info/` and reused on later starts.

**Never commit the `auth_info/` folder, QR codes, session files, or credentials.** The repository ignores these paths.

## Commands

| Command | Purpose |
|---|---|
| `.menu` | Show available commands |
| `.reset` | Clear this chat's AI conversation memory |
| `.tt <TikTok URL>` | Download a public TikTok video you have permission to save |
| `.movie <title>` | Search movie metadata and posters |
| `.tv <title>` | Search TV series |
| `.trailer <title>` | Find an official trailer |
| `.watch <title>` | Find listed legal streaming providers |
| `.imagine <prompt>` | Generate an image using the configured Cloudflare Worker |

Movie and TV discovery uses TMDB metadata, posters, official trailer references, and listed streaming-provider information. It does not provide unauthorized copies or bypass paid services. TMDB attribution and API terms apply.\n\nThe TikTok feature currently uses TikWM, a third-party service that is not an official TikTok API. Availability and response formats can change. Download only content you own or have permission to save, and respect creators' rights and platform terms. Automatic Status viewing sends a read receipt, so the Status poster may be able to see that your account viewed it.

## Environment

| Variable | Default | Description |
|---|---:|---|
| `PORT` | `10000` | HTTP health-check port |
| `BOT_NAME` | `MEDHAN-MD` | Bot display name |
| `PREFIX` | `.` | Command prefix |
| `AUTO_STATUS_SEEN` | `true` | Automatically mark incoming Status updates as viewed |
| `MAX_VIDEO_MB` | `16` | Maximum video size to send (1–32 MB) |
| `TMDB_API_KEY` | — | TMDB API key (required for movie and TV search) |\n| `GEMINI_API_KEY` | — | Gemini API key (required for AI chat) |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` | Gemini model used for replies |
| `IMAGE_API_URL` | — | Your deployed Cloudflare Worker URL (for example `https://your-worker.your-subdomain.workers.dev/`) |
| `IMAGE_API_KEY` | — | Same secret as the Worker `API_KEY` variable |
| `OWNER_NAME` | — | Optional owner display name |
| `OWNER_NUMBER` | — | Owner WhatsApp number with country code, digits only |
| `AUTH_DIR` | `./auth_info` | Session directory |

Health check: `/health`. Image generation requires deploying the Worker from [saurav-z/free-image-generation-api](https://github.com/saurav-z/free-image-generation-api), enabling Workers AI, and configuring its `AI` binding plus a strong `API_KEY`. Then set `IMAGE_API_URL` and `IMAGE_API_KEY` on Render. The repository's advertised request quota is not a guarantee of free image-generation capacity; check Cloudflare Workers AI pricing and limits for your account.

## Render deployment notes

Create a **Web Service** connected to this repository:

- Runtime: Node
- Build command: `npm install`
- Start command: `npm start`
- Plan: Free (for initial testing)

Set the environment variables you need in the Render dashboard.

**Important:** Render Free services have an ephemeral filesystem and do not provide persistent disks. Optional Backblaze B2 support stores an AES-256-GCM encrypted snapshot of the Baileys auth folder and restores it before connecting. Configure the B2 environment variables below to use it. Keep the encryption key private and never commit it. B2 backup reduces re-pairing after redeploys/restarts, but it cannot preserve a session that WhatsApp itself has logged out or revoked. A free service can also sleep or be restarted; 24/7 uptime is not guaranteed.

## Implementation notes

This repository is a clean implementation and does not copy the obfuscated application source from ASITHA-MD. It uses Baileys and other third-party packages under their respective licenses. See each package's license before redistribution.

### Optional Backblaze B2 session backup

Create a **private** B2 bucket and an application key restricted to that bucket with read and write access. Add these Render environment variables:

- `B2_BUCKET`: bucket name
- `B2_ENDPOINT`: S3 endpoint, for example `https://s3.us-west-004.backblazeb2.com`
- `B2_REGION`: matching region, for example `us-west-004`
- `B2_KEY_ID`: application key ID
- `B2_APPLICATION_KEY`: application key
- `SESSION_ENCRYPTION_KEY`: independent random 32-byte key encoded as 64 hexadecimal characters
- `B2_OBJECT_KEY`: optional object path (defaults to `medhan-md/whatsapp-session.enc`)

The session snapshot is encrypted locally with AES-256-GCM before upload. The encryption key is not stored in B2. Keep a secure copy of it: if it is lost, the backup cannot be decrypted. Do not share screenshots containing keys. The service uploads a snapshot periodically and after credential updates, then restores it when the local auth folder is empty. Do not run multiple bot instances against the same session.

VPS Auto Deploy Enabled
