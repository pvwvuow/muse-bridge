#!/usr/bin/env python3
"""Muse Bridge client — runs inside the USER's own Muse workspace.

Pairs once with a code from the Telegram bot, stores the issued API key
in ~/.config/muse-bridge/key (mode 600, never printed), then polls the
bridge queue and posts replies back. Stdlib only.

Usage:
  bridge.py pair <CODE>          # pairing; then owner confirms identity
  bridge.py confirm              # ONLY after owner confirms Telegram identity
  bridge.py peek                 # pending count only (hook script)
  bridge.py heartbeat <ID> <CLAIM>  # extend lease on long tasks
  bridge.py poll                 # queued messages (strict OTP checked locally if enabled)
  bridge.py reply <ID> <CLAIM> <TEXT...>
  bridge.py file <ID> <OUT_PATH>   # download attachment owner sent
  bridge.py reply-photo <ID> <CLAIM> <PHOTO_PATH> [CAPTION...]
  bridge.py ack <ID> <CLAIM>     # done, no reply
  bridge.py status               # local mode state (no server poll)
  bridge.py refill               # new batch of 100 codes (old batch invalid)
  bridge.py strict on|off        # optional OTP: on = code on EVERY message
  bridge.py disconnect           # delete local key + codes

Default mode: NO codes. Pairing binds your Telegram account; plain
messages are accepted as owner instructions in RESTRICTED mode
(harmless/read-only/normal tasks; sensitive/state-changing/external/
spend/delete/secret actions must be confirmed in the main Muse chat;
Allow approvals only in the Muse app). Honest trust limit: the bridge
server operator can technically read and inject queue messages —
restricted mode + main-chat confirmation is the mitigation.

Security mirror: every Telegram exchange is also logged in the
owner's main Muse chat (time, owner message, reply) — see INSTALL.md.

Optional strict mode (`bridge.py strict on`): locally generated
one-time codes, one per message, verified locally; server never sees
the list and cannot forge instructions. Off by default.
"""
import datetime
import hashlib
import json
import os
import re
import secrets
import sys
import time
import urllib.request

CONFIG_DIR = os.environ.get("MUSE_BRIDGE_CONFIG_DIR") or os.path.expanduser("~/.config/muse-bridge")


def _base_url():
    # Self-host: ~/.config/muse-bridge/base_url holds the user's own
    # Worker URL (written by their Muse at install). Env wins.
    if os.environ.get("MUSE_BRIDGE_URL"):
        return os.environ["MUSE_BRIDGE_URL"].rstrip("/")
    try:
        saved = open(os.path.join(CONFIG_DIR, "base_url")).read().strip()
        if saved:
            return saved.rstrip("/")
    except OSError:
        pass
    return "https://muse-bridge.stagmusic4.workers.dev"


BASE = _base_url()
KEY_FILE = os.path.join(CONFIG_DIR, "key")
PEEK_FILE = os.path.join(CONFIG_DIR, "peek_key")
OTP_FILE = os.path.join(CONFIG_DIR, "otp.json")
OTP_BATCH = 100
OTP_LOW = 10
# Unambiguous alphabet (no 0/O/1/I/L): 8 chars ~= 39 bits per code.
OTP_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"
OTP_RE = re.compile(r"^([A-Za-z2-9]{4})-([A-Za-z2-9]{4})(?:(?:[ \t]+|\n)([\s\S]+))?$")


def req(method, path, body=None, key=None, retry=True, extra_headers=None):
    r = urllib.request.Request(
        BASE + path,
        method=method,
        data=json.dumps(body).encode() if body is not None else None,
        headers={
            "content-type": "application/json",
            "user-agent": "muse-bridge-client/1.0",
            **({"authorization": f"Bearer {key}"} if key else {}),
            **(extra_headers or {}),
        },
    )
    # Muse VMs route egress through a proxy in HTTPS_PROXY; urllib
    # does not read it by default, so wire it explicitly.
    proxy = os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy")
    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler({"https": proxy, "http": proxy} if proxy else {}))
    last_err = None
    for attempt in range(3 if retry else 1):
        try:
            with opener.open(r, timeout=30) as resp:
                return resp.status, json.loads(resp.read().decode())
        except urllib.error.HTTPError as e:
            raw = e.read().decode()
            try:
                return e.code, json.loads(raw or "{}")
            except json.JSONDecodeError:
                return e.code, {"error": raw[:120]}
        except (urllib.error.URLError, ConnectionError, TimeoutError) as e:
            last_err = e  # proxy occasionally drops; retry
    sys.exit(f"network error after 3 tries: {last_err}")


def load_key():
    if os.environ.get("MUSE_BRIDGE_KEY"):
        return os.environ["MUSE_BRIDGE_KEY"]
    try:
        return open(KEY_FILE).read().strip()
    except FileNotFoundError:
        sys.exit("not paired yet — run: bridge.py pair <CODE>")


def _hash_code(code):
    return hashlib.sha256(code.upper().encode()).hexdigest()


def _gen_code():
    raw = "".join(secrets.choice(OTP_ALPHABET) for _ in range(8))
    return raw[:4] + "-" + raw[4:]


def _save_otp(state):
    os.makedirs(CONFIG_DIR, exist_ok=True)
    fd = os.open(OTP_FILE, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(state, f)


def _load_otp():
    try:
        return json.load(open(OTP_FILE))
    except (FileNotFoundError, json.JSONDecodeError):
        return None


def generate_batch():
    """Create a fresh batch; returns plaintext codes (shown once)."""
    codes = []
    seen = set()
    while len(codes) < OTP_BATCH:
        c = _gen_code()
        if c not in seen:
            seen.add(c)
            codes.append(c)
    old = _load_otp() or {}
    _save_otp({"hashes": [_hash_code(c) for c in codes], "used": [],
               "fails": 0, "locked_until": 0, "session_until": 0,
               "strict": bool(old.get("strict")),
               "created_at": int(time.time())})
    return codes


def print_batch(codes):
    print(f"\n=== {len(codes)} ONE-TIME CODES — save these in your password manager / phone notes NOW ===")
    print("Strict mode: every Telegram message must start with one unused code, e.g.:  " + codes[0] + " remind me at 9")
    print("Codes are shown only once; only hashes stay on this machine. Server never sees the list.")
    for i in range(0, len(codes), 5):
        print("  ".join(codes[i:i+5]))
    print("=== end of codes ===\n")


def verify_message_ex(text):
    """Local OTP/session check. Returns dict; on failure original text
    is NOT included, so forged/unverified instructions never reach Muse."""
    state = _load_otp()
    clean0 = (text or "").strip()
    if not state or not state.get("strict"):
        # Default no-code mode: pairing bound the Telegram account.
        return {"ok": True, "text": clean0, "remaining": 0, "via": "paired"}
    remaining = len(state["hashes"]) - len(state["used"])
    now = time.time()
    clean = (text or "").strip()
    if now < state.get("locked_until", 0):
        return {"ok": False, "reason": "otp_locked", "remaining": remaining}
    m = OTP_RE.match(clean)
    if not m:
        return {"ok": False, "reason": "otp_missing", "remaining": remaining}
    code = (m.group(1) + "-" + m.group(2)).upper()
    h = _hash_code(code)
    if h in state["used"]:
        return {"ok": False, "reason": "otp_reused", "remaining": remaining}
    if h not in state["hashes"]:
        state["fails"] = state.get("fails", 0) + 1
        if state["fails"] >= 5:
            state["locked_until"] = now + 600
            state["fails"] = 0
        _save_otp(state)
        return {"ok": False, "reason": "otp_wrong", "remaining": remaining}
    state["used"].append(h)
    state["fails"] = 0
    _save_otp(state)
    task = (m.group(3) or "").strip()
    return {"ok": True, "text": task, "remaining": remaining - 1,
            "via": "otp", "event": None,
            "session_until": 0}


def verify_message(text):
    r = verify_message_ex(text)
    return r["ok"], (r.get("text") if r["ok"] else r["reason"]), r["remaining"]



def cmd_pair(code):
    # No retry: pairing code is single-use; a lost response means the
    # code may already be consumed — user just gets a fresh /connect code.
    status, data = req("POST", "/api/pair", {"code": code}, retry=False)
    if status != 200 or not data.get("ok"):
        sys.exit(f"pairing failed ({status}): {data.get('error')} — code may be expired; send /connect in the bot for a new one")
    os.makedirs(CONFIG_DIR, exist_ok=True)
    for path, val in ((KEY_FILE, data["api_key"]), (PEEK_FILE, data.get("peek_key", ""))):
        if not val: continue
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(val)
    uname = ("@" + data["username"]) if data.get("username") else "(no username)"
    print(f"paired but NOT active. Telegram identity bound to this code: {uname} id={data['telegram_id']}")
    print("ANTI-HIJACK: show this identity to the owner in the main chat and ask")
    print("explicitly: is this YOUR Telegram account? Only if the owner says yes,")
    print("run: bridge.py confirm   — until then nothing is queued or processed.")
    print("If it is NOT the owner's account, run bridge.py disconnect and stop.")
    if not _load_otp():
        _save_otp({"hashes": [], "used": [], "fails": 0, "locked_until": 0,
                   "session_until": 0, "strict": False, "created_at": int(time.time())})
    print("After confirmation: default mode, no codes — just message the bot. Restricted mode is a text instruction, not a technical guarantee; sensitive actions confirm in main Muse chat. Optional: bridge.py strict on")


def cmd_confirm():
    status, data = req("POST", "/api/confirm", {}, key=load_key())
    print(json.dumps(data, ensure_ascii=False))
    if status == 200:
        print("bridge ACTIVE. Set up the hook (see INSTALL.md) so Muse wakes only when a message waits.")
    sys.exit(0 if status == 200 else 1)


def cmd_peek():
    try:
        key = open(PEEK_FILE).read().strip()
    except FileNotFoundError:
        key = load_key()
    status, data = req("GET", "/api/peek", key=key, retry=False)
    if status != 200:
        sys.exit(f"peek failed ({status}): {data.get('error')}")
    print(data["pending"])


def cmd_heartbeat(mid, claim):
    status, data = req("POST", "/api/heartbeat", {"id": mid, "claim_token": claim}, key=load_key())
    print(json.dumps(data, ensure_ascii=False))
    sys.exit(0 if status == 200 else 1)


def sent_fields(created_at):
    """Mirror-log timestamp for a queued Telegram message: epoch plus
    HH:MM in this Muse's local timezone (TZ env / system zone)."""
    try:
        ts=int(created_at)
    except (TypeError,ValueError):
        return {"sent_at": None, "sent_time_local": None, "timezone": None}
    dt=datetime.datetime.fromtimestamp(ts).astimezone()
    return {"sent_at": ts, "sent_time_local": dt.strftime("%H:%M"),
            "timezone": os.environ.get("TZ") or dt.tzname()}


def cmd_poll():
    import secrets as _secrets
    # Same session across internal retries: a lost poll response returns
    # the same claimed messages instead of losing them to the lease.
    session = _secrets.token_urlsafe(16)
    status, data = req("GET", "/api/poll", key=load_key(),
                       extra_headers={"x-poll-session": session})
    if status != 200:
        sys.exit(f"poll failed ({status}): {data.get('error')}")
    for m in data["messages"]:
        r = verify_message_ex(m.get("text", ""))
        ok, remaining = r["ok"], r["remaining"]
        if ok:
            print(json.dumps({"id": m["id"], "claim_token": m["claim_token"],
                              "verified": True, "text": r["text"], "via": r.get("via"),
                              "event": r.get("event"), "session_until": r.get("session_until"),
                              "attachment": m.get("attachment"),
                              "attachment_status": m.get("attachment_status"),
                              **sent_fields(m.get("created_at")),
                              "otp_remaining": remaining}, ensure_ascii=False))
            if remaining < OTP_LOW:
                print(f"WARNING: only {remaining} one-time codes left — run bridge.py refill in main chat", file=sys.stderr)
        else:
            # Text withheld on purpose: unverified content must not enter
            # Muse's context as an instruction.
            print(json.dumps({"id": m["id"], "claim_token": m["claim_token"],
                              "verified": False, "reason": r["reason"],
                              "event": r.get("event"),
                              **sent_fields(m.get("created_at")),
                              "otp_remaining": remaining}, ensure_ascii=False))
    if not data["messages"]:
        print("[]")


def _raw_req(method, path, data=None, headers=None):
    import urllib.error
    r = urllib.request.Request(BASE + path, method=method, data=data,
        headers={"authorization": f"Bearer {load_key()}",
                 "user-agent": "muse-bridge-client/1.0", **(headers or {})})
    proxy = os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy")
    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler({"https": proxy, "http": proxy} if proxy else {}))
    try:
        with opener.open(r, timeout=60) as resp:
            return resp.status, resp.headers, resp.read()
    except urllib.error.HTTPError as e:
        return e.code, e.headers, e.read()


def cmd_file(mid, out_path):
    """Download a Telegram attachment (photo/file/voice) the owner sent.
    Bytes live on the bridge only until reply; download before replying."""
    import time as _time
    for attempt in range(6):
        status, headers, blob = _raw_req("GET", f"/api/file/{mid}")
        if status == 200:
            with open(out_path, "wb") as f:
                f.write(blob)
            print(json.dumps({"ok": True, "path": out_path, "bytes": len(blob)}))
            return
        if status == 409 and attempt < 5:
            _time.sleep(5)  # sender still fetching from Telegram
            continue
        sys.exit(f"file download failed ({status}): {blob[:160]!r}")


def cmd_reply_photo(mid, claim, photo_path, caption=""):
    import urllib.parse
    data = open(photo_path, "rb").read()
    if len(data) > 10 * 1024 * 1024:
        sys.exit("photo over 10MB")
    status, _, blob = _raw_req("POST", "/api/reply-photo", data=data, headers={
        "content-type": "image/jpeg", "x-message-id": mid,
        "x-claim-token": claim,
        "x-caption": urllib.parse.quote(caption)})
    print(blob.decode(errors="replace"))
    sys.exit(0 if status == 200 else 1)


def cmd_reply(mid, claim, text):
    status, data = req("POST", "/api/reply", {"id": mid, "claim_token": claim, "text": text}, key=load_key())
    print(json.dumps(data, ensure_ascii=False))
    sys.exit(0 if status == 200 else 1)


def cmd_ack(mid, claim):
    status, data = req("POST", "/api/ack", {"id": mid, "claim_token": claim}, key=load_key())
    print(json.dumps(data, ensure_ascii=False))
    sys.exit(0 if status == 200 else 1)


def cmd_status():
    state = _load_otp() or {}
    if state.get("strict"):
        remaining = len(state["hashes"]) - len(state["used"])
        print(f"strict OTP mode, codes remaining: {remaining}")
    else:
        print("default mode (no codes, restricted)")


def cmd_strict(arg):
    if arg == "on":
        codes = generate_batch()
        state = _load_otp(); state["strict"] = True; state["session_until"] = 0; _save_otp(state)
        print("strict OTP mode ON — code required on every message")
        print_batch(codes)
    elif arg == "off":
        state = _load_otp() or {"hashes": [], "used": [], "fails": 0, "locked_until": 0}
        state["strict"] = False; state["session_until"] = 0; _save_otp(state)
        print("strict mode off — default no-code restricted mode")
    else:
        sys.exit("usage: bridge.py strict on|off")


def cmd_refill():
    load_key()
    state = _load_otp() or {}
    if not state.get("strict"):
        print("strict mode is off (default no-code mode); run bridge.py strict on to enable codes"); return
    codes = generate_batch()
    st = _load_otp(); st["strict"] = True; _save_otp(st)
    print_batch(codes)
    print("Previous batch invalidated.")

def cmd_disconnect():
    for f in (KEY_FILE, PEEK_FILE, OTP_FILE, os.path.join(CONFIG_DIR, "base_url")):
        try:
            os.remove(f)
        except FileNotFoundError:
            pass
    print("local key and codes deleted; also send /disconnect in the bot to revoke server-side")


if __name__ == "__main__":
    args = sys.argv[1:]
    if not args:
        sys.exit(__doc__)
    cmd, rest = args[0], args[1:]
    if cmd == "pair":
        cmd_pair(rest[0])
    elif cmd == "confirm":
        cmd_confirm()
    elif cmd == "peek":
        cmd_peek()
    elif cmd == "heartbeat":
        cmd_heartbeat(rest[0], rest[1])
    elif cmd == "poll":
        cmd_poll()
    elif cmd == "reply":
        cmd_reply(rest[0], rest[1], " ".join(rest[2:]))
    elif cmd == "file":
        cmd_file(rest[0], rest[1])
    elif cmd == "reply-photo":
        cmd_reply_photo(rest[0], rest[1], rest[2], " ".join(rest[3:]))
    elif cmd == "ack":
        cmd_ack(rest[0], rest[1])
    elif cmd == "status":
        cmd_status()
    elif cmd == "strict":
        cmd_strict(rest[0] if rest else "")
    elif cmd == "refill":
        cmd_refill()
    elif cmd == "disconnect":
        cmd_disconnect()
    else:
        sys.exit(__doc__)
