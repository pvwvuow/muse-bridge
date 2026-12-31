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
  it for an API key issued by the bridge server.
- The API key is stored only in `~/.config/muse-bridge/key` (mode 600).
  Never print it in chat, commit it, or send it anywhere except as the
  `Authorization: Bearer` header to the bridge server itself.
- Revoke: owner sends /disconnect in the bot, or
  `POST /api/disconnect` with the key. After revocation polls return 401.
  `bridge.py disconnect` also deletes the local key and code hashes.

## One-time codes (anti-forgery)
- At pairing, `bridge.py` locally generates 100 one-time codes, prints
  them once for the owner to save, and stores only SHA-256 hashes in
  `~/.config/muse-bridge/otp.json` (mode 600). The server never
  receives the list or hashes.
- Each Telegram task starts with an unused code: `<CODE> <task>`.
  Poll verifies + burns the code locally before text reaches Muse;
  missing/wrong/reused codes are rejected with text withheld.
- Refill: `bridge.py refill` (old batch invalid). 5 wrong codes lock
  verification 10 minutes.
- Trust limits: operator can read plaintext in transit / deny service;
  cannot forge owner instructions. Sensitive actions still confirm in
  the main Muse chat.

## API (base https://muse-bridge.stagmusic4.workers.dev)
- `POST /api/pair {code}` → `{api_key, telegram_id}` (once)
- `GET /api/poll` (Bearer) → claims up to 5 queued messages
  `{id, text, claim_token, created_at}`; 10-min lease, stale claims requeue
- `POST /api/reply {id, claim_token, text}` (Bearer) → delivered to Telegram
- `POST /api/ack {id, claim_token}` (Bearer) → done, no reply
- `POST /api/disconnect` (Bearer)
- `GET /health`, `GET /install`, `GET /bridge.py`

## Client
`~/workspace/muse-bridge/bridge.py` wraps the API; see the
muse-bridge-telegram skill for the polling cron and reply rules.
Allow approvals always stay in the Muse app, never in Telegram.
