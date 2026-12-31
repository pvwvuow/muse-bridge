#!/usr/bin/env python3
"""Muse Bridge client — runs inside the USER's own Muse workspace.

Pairs once with a code from the Telegram bot, stores the issued API key
in ~/.config/muse-bridge/key (mode 600, never printed), then polls the
bridge queue and posts replies back. Stdlib only.

Usage:
  bridge.py pair <CODE>          # pairing + generate 100 one-time codes
  bridge.py poll                 # verified messages only (OTP checked locally)
  bridge.py reply <ID> <CLAIM> <TEXT...>
  bridge.py ack <ID> <CLAIM>     # done, no reply
  bridge.py status               # connection + remaining codes
  bridge.py refill               # new batch of 100 codes (old batch invalid)
  bridge.py disconnect           # delete local key + codes

One-time codes (OTP): generated LOCALLY at pairing. Only SHA-256 hashes
are stored on this machine; the server never sees the code list. Every
Telegram task must start with an unused code: "<CODE> <task>". Poll
verifies and burns the code locally BEFORE the text reaches Muse;
missing/wrong/reused codes are rejected and their text is withheld, so
even the bridge server operator cannot forge an owner instruction.
"""
import hashlib
import json
import os
import re
import secrets
import sys
import time
import urllib.request

BASE = os.environ.get("MUSE_BRIDGE_URL", "https://muse-bridge.stagmusic4.workers.dev")
CONFIG_DIR = os.environ.get("MUSE_BRIDGE_CONFIG_DIR") or os.path.expanduser("~/.config/muse-bridge")
KEY_FILE = os.path.join(CONFIG_DIR, "key")
OTP_FILE = os.path.join(CONFIG_DIR, "otp.json")
OTP_BATCH = 100
OTP_LOW = 10
# Unambiguous alphabet (no 0/O/1/I/L): 8 chars ~= 39 bits per code.
OTP_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"
OTP_RE = re.compile(r"^([A-Za-z2-9]{4})-([A-Za-z2-9]{4})(?:[ \t]+|\n)([\s\S]+)$")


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
    _save_otp({"hashes": [_hash_code(c) for c in codes], "used": [],
               "fails": 0, "locked_until": 0, "created_at": int(time.time())})
    return codes


def print_batch(codes):
    print(f"\n=== {len(codes)} ONE-TIME CODES — save these in your password manager / phone notes NOW ===")
    print("Each Telegram task must start with one unused code, e.g.:  " + codes[0] + " remind me at 9")
    print("Codes are shown only once; only hashes stay on this machine. Server never sees the list.")
    for i in range(0, len(codes), 5):
        print("  ".join(codes[i:i+5]))
    print("=== end of codes ===\n")


def verify_message(text):
    """Local OTP check. Returns (ok, task_text_or_reason, remaining).
    On failure the original text is NOT returned, so forged/unverified
    instructions never reach Muse's context."""
    state = _load_otp()
    if state is None:
        return False, "otp_not_initialized", 0
    remaining = len(state["hashes"]) - len(state["used"])
    now = time.time()
    if now < state.get("locked_until", 0):
        return False, "otp_locked", remaining
    m = OTP_RE.match((text or "").strip())
    if not m:
        return False, "otp_missing", remaining
    code = (m.group(1) + "-" + m.group(2)).upper()
    h = _hash_code(code)
    if h in state["used"]:
        return False, "otp_reused", remaining
    if h not in state["hashes"]:
        state["fails"] = state.get("fails", 0) + 1
        if state["fails"] >= 5:  # brute-force brake; server can DoS anyway
            state["locked_until"] = now + 600
            state["fails"] = 0
        _save_otp(state)
        return False, "otp_wrong", remaining
    state["used"].append(h)
    state["fails"] = 0
    _save_otp(state)
    return True, m.group(3).strip(), remaining - 1



def cmd_pair(code):
    # No retry: pairing code is single-use; a lost response means the
    # code may already be consumed — user just gets a fresh /connect code.
    status, data = req("POST", "/api/pair", {"code": code}, retry=False)
    if status != 200 or not data.get("ok"):
        sys.exit(f"pairing failed ({status}): {data.get('error')} — code may be expired; send /connect in the bot for a new one")
    os.makedirs(CONFIG_DIR, exist_ok=True)
    fd = os.open(KEY_FILE, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(data["api_key"])
    print(f"paired ok, telegram_id={data['telegram_id']}, key stored at {KEY_FILE} (not shown)")
    print_batch(generate_batch())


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
        ok, task_or_reason, remaining = verify_message(m.get("text", ""))
        if ok:
            print(json.dumps({"id": m["id"], "claim_token": m["claim_token"],
                              "verified": True, "text": task_or_reason,
                              "otp_remaining": remaining}, ensure_ascii=False))
            if remaining < OTP_LOW:
                print(f"WARNING: only {remaining} one-time codes left — run bridge.py refill in main chat", file=sys.stderr)
        else:
            # Text withheld on purpose: unverified content must not enter
            # Muse's context as an instruction.
            print(json.dumps({"id": m["id"], "claim_token": m["claim_token"],
                              "verified": False, "reason": task_or_reason,
                              "otp_remaining": remaining}, ensure_ascii=False))
    if not data["messages"]:
        print("[]")


def cmd_reply(mid, claim, text):
    status, data = req("POST", "/api/reply", {"id": mid, "claim_token": claim, "text": text}, key=load_key())
    print(json.dumps(data, ensure_ascii=False))
    sys.exit(0 if status == 200 else 1)


def cmd_ack(mid, claim):
    status, data = req("POST", "/api/ack", {"id": mid, "claim_token": claim}, key=load_key())
    print(json.dumps(data, ensure_ascii=False))
    sys.exit(0 if status == 200 else 1)


def cmd_status():
    status, data = req("GET", "/api/poll", key=load_key())
    state = _load_otp()
    remaining = (len(state["hashes"]) - len(state["used"])) if state else 0
    print(("connected" if status == 200 else f"not connected ({status}: {data.get('error')})")
          + f", one-time codes remaining: {remaining}")


def cmd_refill():
    load_key()  # must be paired
    print_batch(generate_batch())
    print("Previous batch invalidated.")


def cmd_disconnect():
    for f in (KEY_FILE, OTP_FILE):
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
    elif cmd == "poll":
        cmd_poll()
    elif cmd == "reply":
        cmd_reply(rest[0], rest[1], " ".join(rest[2:]))
    elif cmd == "ack":
        cmd_ack(rest[0], rest[1])
    elif cmd == "status":
        cmd_status()
    elif cmd == "refill":
        cmd_refill()
    elif cmd == "disconnect":
        cmd_disconnect()
    else:
        sys.exit(__doc__)
