#!/usr/bin/env python3
"""Outbound relay sender for Muse Bridge on @Aimuse_Aibot.

Worker queues Telegram replies in D1 (it never holds the bot token).
This sender long-polls /admin/outbound?wait=20 (Worker holds the
request until a message lands, so delivery is ~1s, not a fixed
interval), sends each via the Secure Vault surrogate
(custom.muse-iran-bot), and acks. Token never printed/stored.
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


def worker(method: str, path: str, payload: dict | None = None,
           timeout: int = 30) -> dict:
    req = urllib.request.Request(
        BASE + path,
        data=json.dumps(payload).encode() if payload is not None else None,
        headers={"Content-Type": "application/json", "User-Agent": "Mozilla/5.0 muse-bridge-sender", "x-admin-secret": admin_secret()},
        method=method,
    )
    with _open(req, timeout) as r:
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
                "allowed_updates": ["message", "callback_query"],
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


SENT_MAP_FILE = Path.home() / ".config" / "muse-bridge" / "sent-map.json"


def _sent_map() -> dict:
    try:
        return json.loads(SENT_MAP_FILE.read_text(encoding="utf-8"))
    except Exception:
        return {}


def _remember_sent(outbound_id: str, tg_message_id) -> None:
    if not tg_message_id:
        return
    SENT_MAP_FILE.parent.mkdir(parents=True, exist_ok=True)
    data = _sent_map(); data[outbound_id] = tg_message_id
    if len(data) > 500:
        data = dict(list(data.items())[-250:])
    fd = os.open(SENT_MAP_FILE, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(data, f)


def _auth_for(bot_id) -> str:
    if bot_id:
        token = _child_tokens().get(str(bot_id))
        if not token:
            raise RuntimeError(f"child bot {bot_id} token missing on sender")
        return token
    return str(dynamic_credential_entry(CREDENTIAL_NAME)["surrogate"]).strip()


def _tg_multipart(auth: str, method: str, fields: dict, file_field: str,
                  filename: str, data: bytes, content_type: str) -> dict:
    boundary = "----musebridge" + secrets.token_hex(8)
    body = b""
    for k, v in fields.items():
        body += (f"--{boundary}\r\nContent-Disposition: form-data; name=\"{k}\"\r\n\r\n{v}\r\n").encode()
    body += (f"--{boundary}\r\nContent-Disposition: form-data; name=\"{file_field}\"; "
             f"filename=\"{filename}\"\r\nContent-Type: {content_type}\r\n\r\n").encode()
    body += data + f"\r\n--{boundary}--\r\n".encode()
    req = urllib.request.Request(
        f"https://api.telegram.org/bot{auth}/{method}", data=body,
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}"}, method="POST")
    try:
        with _open(req, 60, tries=2) as r:
            return read_json_response(r)
    except urllib.error.HTTPError as e:
        return json.loads(e.read().decode() or "{}")


def execute_outbound(m: dict):
    """Returns tg_message_id or None. Kinds: send/edit/delete/
    answer_callback/chat_action/photo (panel UX)."""
    kind = m.get("kind") or "send"
    payload = json.loads(m["payload_json"]) if m.get("payload_json") else {}
    auth = _auth_for(m.get("bot_id"))
    chat_id = m["chat_id"]
    if kind == "send":
        markup = json.loads(m["markup_json"]) if m.get("markup_json") else None
        body = {"chat_id": chat_id, "text": m["text"]}
        if markup:
            body["reply_markup"] = markup
        res = tg_api(auth, "sendMessage", body)
        if not res.get("ok"):
            raise RuntimeError(f"sendMessage: {res.get('description')}")
        tg_id = (res.get("result") or {}).get("message_id")
        _remember_sent(m["id"], tg_id)
        return tg_id
    if kind == "edit":
        thinking_id = _sent_map().get(payload.get("thinking_outbound_id") or "")
        if not thinking_id:
            # Thinking message never landed; send reply as fresh message.
            return execute_outbound({**m, "kind": "send", "payload_json": None})
        body = {"chat_id": chat_id, "message_id": thinking_id, "text": m["text"]}
        if m.get("markup_json"):
            body["reply_markup"] = json.loads(m["markup_json"])
        if payload.get("parse_mode"):
            body["parse_mode"] = payload["parse_mode"]
        res = tg_api(auth, "editMessageText", body)
        if not res.get("ok") and "not modified" not in str(res.get("description", "")):
            return execute_outbound({**m, "kind": "send", "payload_json": None})
        return thinking_id
    if kind == "delete":
        thinking_id = _sent_map().get(payload.get("thinking_outbound_id") or "")
        if thinking_id:
            tg_api(auth, "deleteMessage", {"chat_id": chat_id, "message_id": thinking_id})
        return None
    if kind == "answer_callback":
        tg_api(auth, "answerCallbackQuery",
               {"callback_query_id": payload.get("callback_query_id")})
        return None
    if kind == "chat_action":
        tg_api(auth, "sendChatAction",
               {"chat_id": chat_id, "action": payload.get("action", "typing")})
        return None
    if kind == "photo":
        msg_id = str(payload.get("r2_key", "")).removeprefix("out/")
        req = urllib.request.Request(
            f"{BASE}/admin/attachments/{msg_id}",
            headers={"x-admin-secret": admin_secret(),
                     "User-Agent": "Mozilla/5.0 muse-bridge-sender"}, method="GET")
        with _open(req, 60) as r:
            data = r.read()
            ctype = r.headers.get("content-type", "image/jpeg")
        fields = {"chat_id": str(chat_id)}
        if m.get("text"):
            fields["caption"] = m["text"]
        res = _tg_multipart(auth, "sendPhoto", fields, "photo", "photo.jpg", data, ctype)
        if not res.get("ok"):
            raise RuntimeError(f"sendPhoto: {res.get('description')}")
        thinking_id = _sent_map().get(payload.get("thinking_outbound_id") or "")
        if thinking_id:
            tg_api(auth, "deleteMessage", {"chat_id": chat_id, "message_id": thinking_id})
        return (res.get("result") or {}).get("message_id")
    raise RuntimeError(f"unknown outbound kind {kind}")


def process_attachments() -> int:
    """Download Telegram attachments (photo/file/voice) and upload bytes
    to the Worker R2 so the user's Muse can fetch them. Scrubbed after
    reply by the Worker."""
    try:
        data = worker("GET", "/admin/attachments/pending")
    except Exception as e:
        print(f"attachments check failed: {e}", file=sys.stderr)
        return 0
    done = 0
    for item in data.get("pending", []):
        att = item.get("attachment") or {}
        try:
            auth = _auth_for(item.get("bot_id"))
            res = tg_api(auth, "getFile", {"file_id": att["file_id"]})
            file_path = (res.get("result") or {}).get("file_path")
            if not res.get("ok") or not file_path:
                raise RuntimeError(f"getFile: {res.get('description', 'no path')}")
            req = urllib.request.Request(
                f"https://api.telegram.org/file/bot{auth}/{file_path}", method="GET")
            with _open(req, 60) as r:
                blob = r.read()
            if len(blob) > 10 * 1024 * 1024:
                raise RuntimeError("attachment over 10MB")
            up = urllib.request.Request(
                f"{BASE}/admin/attachments/{item['id']}", data=blob,
                headers={"x-admin-secret": admin_secret(),
                         "Content-Type": att.get("mime", "application/octet-stream"),
                         "User-Agent": "Mozilla/5.0 muse-bridge-sender"}, method="POST")
            with _open(up, 60) as r:
                json.loads(r.read().decode() or "{}")
            done += 1
        except Exception as e:
            print(f"attachment {item.get('id')} failed: {e}", file=sys.stderr, flush=True)
            try:
                worker("POST", "/admin/attachments/fail", {"id": item["id"]})
            except Exception:
                pass
    return done


def run_once(wait: int = 0) -> int:
    process_managed_pending()
    process_attachments()
    # Long-poll: Worker holds up to `wait`s and returns the moment a
    # message is queued. Timeout must exceed the hold + proxy overhead.
    data = worker("GET", f"/admin/outbound?wait={wait}",
                  timeout=wait + 25)
    sent = 0
    for m in data.get("messages", []):
        try:
            tg_id = execute_outbound(m)
            try:
                worker("POST", "/admin/outbound/ack",
                       {"id": m["id"], "claim_token": m["claim_token"], "ok": True,
                        "tg_message_id": tg_id})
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
    # --interval is now only the error backoff; normal pacing is the
    # 20s long-poll hold inside run_once.
    ap.add_argument("--interval", type=int, default=5)
    a = ap.parse_args()
    if a.loop:
        while True:
            try:
                n = run_once(wait=20)
                if n:
                    print(f"sent {n}", flush=True)
            except Exception as e:
                print(f"sender error: {e}", file=sys.stderr, flush=True)
                time.sleep(a.interval)
    else:
        print(f"sent {run_once()}")
