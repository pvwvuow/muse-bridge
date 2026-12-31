#!/usr/bin/env python3
"""Outbound relay sender for Muse Bridge on @Aimuse_Aibot.

Worker queues Telegram replies in D1 (it never holds the bot token).
This sender polls /admin/outbound, sends each via the Secure Vault
surrogate (custom.muse-iran-bot), and acks. Token never printed/stored.
Run once (cron/systemd timer) or with --loop for continuous polling.
"""
from __future__ import annotations
import argparse, http.client, json, os, secrets, sys, time, urllib.error, urllib.request
from pathlib import Path

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import dynamic_credential_entry, read_json_response

BASE = "https://muse-bridge.stagmusic4.workers.dev"
ADMIN_SECRET_FILE = Path(__file__).resolve().parent.parent / ".admin-secret"
CREDENTIAL_NAME = "custom.muse-iran-bot"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused")


def _opener():
    # Muse VMs route egress through HTTPS_PROXY; urllib's default opener
    # ignores env proxies, and build_opener(NoRedirect()) drops ProxyHandler
    # entirely — direct connections get closed by the egress proxy
    # ("Remote end closed connection without response"). Wire it explicitly,
    # same pattern as user-package/bridge.py.
    proxy = os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy")
    return urllib.request.build_opener(
        NoRedirect(),
        urllib.request.ProxyHandler({"https": proxy, "http": proxy} if proxy else {}),
    )


OPENER = _opener()

TRANSIENT = (urllib.error.URLError, ConnectionError, TimeoutError,
             http.client.RemoteDisconnected, http.client.IncompleteRead)


def _open(req, timeout, tries=4):
    """Open with retries on transient proxy/connection drops."""
    last = None
    for attempt in range(tries):
        try:
            return OPENER.open(req, timeout=timeout)
        except urllib.error.HTTPError:
            raise  # real HTTP response; caller handles
        except TRANSIENT as e:
            last = e
            time.sleep(1.5 * (attempt + 1))
    raise last


def admin_secret() -> str:
    return ADMIN_SECRET_FILE.read_text(encoding="utf-8").strip()


def worker(method: str, path: str, payload: dict | None = None) -> dict:
    req = urllib.request.Request(
        BASE + path,
        data=json.dumps(payload).encode() if payload is not None else None,
        headers={"Content-Type": "application/json", "User-Agent": "Mozilla/5.0 muse-bridge-sender", "x-admin-secret": admin_secret()},
        method=method,
    )
    with _open(req, 30) as r:
        return json.loads(r.read().decode())


CHILD_TOKENS_FILE = Path.home() / ".config" / "muse-bridge" / "child-bots.json"


def _child_tokens() -> dict:
    try:
        return json.loads(CHILD_TOKENS_FILE.read_text(encoding="utf-8"))
    except Exception:
        return {}


def _save_child_token(bot_id: int, token: str) -> None:
    CHILD_TOKENS_FILE.parent.mkdir(parents=True, exist_ok=True)
    data = _child_tokens(); data[str(bot_id)] = token
    fd = os.open(CHILD_TOKENS_FILE, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(data, f)


def tg_api(token_or_surrogate: str, method: str, payload: dict) -> dict:
    req = urllib.request.Request(
        f"https://api.telegram.org/bot{token_or_surrogate}/{method}",
        data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json"}, method="POST",
    )
    try:
        with _open(req, 20, tries=2) as r:
            return read_json_response(r)
    except urllib.error.HTTPError as e:
        return json.loads(e.read().decode() or "{}")


def tg_send(chat_id: int, text: str, bot_id=None, markup_json=None) -> None:
    if bot_id:
        token = _child_tokens().get(str(bot_id))
        if not token:
            raise RuntimeError(f"child bot {bot_id} token missing on sender")
        auth = token
    else:
        auth = str(dynamic_credential_entry(CREDENTIAL_NAME)["surrogate"]).strip()
    payload = {"chat_id": chat_id, "text": text}
    if markup_json:
        try:
            payload["reply_markup"] = json.loads(markup_json)
        except Exception:
            pass
    req = urllib.request.Request(
        f"https://api.telegram.org/bot{auth}/sendMessage",
        data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json"}, method="POST",
    )
    try:
        with _open(req, 20, tries=2) as r:
            result = read_json_response(r)
    except urllib.error.HTTPError as e:
        result = json.loads(e.read().decode() or "{}")
    if not result.get("ok"):
        raise RuntimeError(f"sendMessage failed: {result.get('description', 'unknown')}")


def process_managed_pending() -> int:
    """One-tap personal bots: fetch child token via manager surrogate,
    point child webhook at the Worker, store token locally (600)."""
    try:
        data = worker("GET", "/admin/managed/pending")
    except Exception as e:
        print(f"managed pending check failed: {e}", file=sys.stderr)
        return 0
    done = 0
    for item in data.get("pending", []):
        bot_id, owner_id = item["bot_id"], item["owner_id"]
        try:
            surrogate = str(dynamic_credential_entry(CREDENTIAL_NAME)["surrogate"]).strip()
            res = tg_api(surrogate, "getManagedBotToken", {"user_id": bot_id})
            token = res.get("result") if res.get("ok") else None
            if not token or ":" not in str(token):
                raise RuntimeError(f"getManagedBotToken: {res.get('description', 'no token')}")
            secret = secrets.token_hex(32)
            wh = tg_api(str(token), "setWebhook", {
                "url": f"{BASE}/tg/child/{bot_id}",
                "secret_token": secret,
                "allowed_updates": ["message"],
            })
            if not wh.get("ok"):
                raise RuntimeError(f"setWebhook: {wh.get('description', 'failed')}")
            _save_child_token(bot_id, str(token))
            worker("POST", "/admin/managed/ack", {
                "bot_id": bot_id, "owner_id": owner_id,
                "username": item.get("username"), "webhook_secret": secret})
            done += 1
            print(f"managed bot {bot_id} registered", flush=True)
        except Exception as e:
            print(f"managed bot {bot_id} failed: {e}", file=sys.stderr, flush=True)
            try:
                worker("POST", "/admin/managed/fail",
                       {"bot_id": bot_id, "owner_id": owner_id, "error": str(e)[:200]})
            except Exception:
                pass
    return done


def run_once() -> int:
    process_managed_pending()
    data = worker("GET", "/admin/outbound")
    sent = 0
    for m in data.get("messages", []):
        try:
            tg_send(m["chat_id"], m["text"], m.get("bot_id"), m.get("markup_json"))
            try:
                worker("POST", "/admin/outbound/ack",
                       {"id": m["id"], "claim_token": m["claim_token"], "ok": True})
            except urllib.error.HTTPError as e:
                # 409 claim_mismatch after a retried ack = first ack already
                # landed and message is marked sent; not a failure.
                if e.code != 409:
                    raise
            sent += 1
        except Exception as e:  # ack failure so it requeues (max 5 attempts)
            try:
                worker("POST", "/admin/outbound/ack",
                       {"id": m["id"], "claim_token": m["claim_token"],
                        "ok": False, "error": str(e)[:200]})
            except Exception:
                pass
            print(f"outbound {m['id']} failed: {e}", file=sys.stderr)
    return sent


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--loop", action="store_true")
    ap.add_argument("--interval", type=int, default=20)
    a = ap.parse_args()
    if a.loop:
        while True:
            try:
                n = run_once()
                if n:
                    print(f"sent {n}", flush=True)
            except Exception as e:
                print(f"sender error: {e}", file=sys.stderr, flush=True)
            time.sleep(a.interval)
    else:
        print(f"sent {run_once()}")
