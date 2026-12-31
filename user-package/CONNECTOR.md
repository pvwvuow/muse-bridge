# Muse Bridge connector

- `custom.muse-bridge` connects this Muse to the Muse Bridge server
  (`https://muse-bridge.stagmusic4.workers.dev`), which relays the
  owner's Telegram messages from the bridge bot into this Muse and
  sends replies back. Reverse bridge: this Muse connects outbound;
  the bot never logs into this account and no Muse password/cookie/
  token leaves this machine.

## Credential
- Pairing: owner sends /connect in the Telegram bot, gets a short code
  (15 min), gives it to this Muse. `bridge.py pair <CODE>` exchanges
  it for an API key + count-only peek key, but activates NOTHING:
  Muse shows the bound Telegram username/id and runs
  `bridge.py confirm` only after the owner's explicit yes (anti-hijack:
  an attacker could otherwise feed their own code to a victim).
- The API key is stored only in `~/.config/muse-bridge/key` (mode 600).
  Never print it in chat, commit it, or send it anywhere except as the
  `Authorization: Bearer` header to the bridge server itself.
- Revoke: owner sends /disconnect in the bot, or
  `POST /api/disconnect` with the key. After revocation polls return 401.
  `bridge.py disconnect` also deletes the local key and code hashes.

## Modes
- Default: NO codes. Pairing binds the Telegram account; plain messages
  are owner instructions in restricted mode (normal tasks run directly;
  spend/delete/send/publish/security/secret actions confirm in main chat;
  Allow only in app). Honest limit: restricted mode is a text
  instruction, not a technical guarantee; operator can read/inject
  queue messages and deny service.
- Optional strict OTP (`bridge.py strict on`, off by default): 100
  locally generated one-time codes, hashes only local (mode 600),
  server never sees list, code per message, forgery prevented.
  `bridge.py refill` new batch; 5 wrong codes lock 10 minutes.

## Security mirror
Every Telegram exchange is mirrored into the owner's main Muse chat
(one message: «📨 تلگرام ساعت HH:MM — شما: … / پاسخ: …», using poll's
`sent_time_local`). Mirror stays only in that main chat, never sent
elsewhere; rejected messages log time+reason without text.

## API (base https://muse-bridge.stagmusic4.workers.dev)
- `POST /api/pair {code}` → `{api_key, peek_key, telegram_id, username, confirmation_required}` (once)
- `POST /api/confirm` (Bearer) → activates after owner identity confirmation
- `GET /api/peek` (peek token) → `{pending}` count only, for the hook
- `POST /api/heartbeat {id, claim_token}` → extends 30-min claim lease
- `GET /api/poll` (Bearer) → claims up to 5 queued messages
  `{id, text, claim_token, created_at}`; 30-min lease, stale claims requeue
- `POST /api/reply {id, claim_token, text}` (Bearer) → delivered to Telegram
- `POST /api/ack {id, claim_token}` (Bearer) → done, no reply
- `POST /api/disconnect` (Bearer)
- `GET /health`, `GET /install`, `GET /bridge.py`

## Client
`~/workspace/muse-bridge/bridge.py` wraps the API; see the
muse-bridge-telegram skill for the hook and reply rules. Install
bridge.py from the public repo with SHA-256 pinning (INSTALL.md).
Allow approvals always stay in the Muse app, never in Telegram.
