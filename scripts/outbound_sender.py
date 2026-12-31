#!/usr/bin/env python3
"""Outbound relay sender for Muse Bridge on @Aimuse_Aibot.

Worker queues Telegram replies in D1 (it never holds the bot token).
This sender polls /admin/outbound, sends each via the Secure Vault
surrogate (custom.muse-iran-bot), and acks. Token never printed/stored.
Run once (cron/systemd timer) or with --loop for continuous polling.
"""
from __future__ import annotations
import argparse, json, sys, time, urllib.error, urllib.request
from pathlib import Path

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import dynamic_credential_entry, read_json_response

BASE = "https://muse-bridge.stagmusic4.workers.dev"
ADMIN_SECRET_FILE = Path(__file__).resolve().parent.parent / ".admin-secret"
CREDENTIAL_NAME = "custom.muse-iran-bot"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused")


OPENER = urllib.request.build_opener(NoRedirect())


def admin_secret() -> str:
    return ADMIN_SECRET_FILE.read_text(encoding="utf-8").strip()


def worker(method: str, path: str, payload: dict | None = None) -> dict:
    req = urllib.request.Request(
        BASE + path,
        data=json.dumps(payload).encode() if payload is not None else None,
        headers={"Content-Type": "application/json", "User-Agent": "Mozilla/5.0 muse-bridge-sender", "x-admin-secret": admin_secret()},
        method=method,
    )
    with OPENER.open(req, timeout=30) as r:
        return json.loads(r.read().decode())


def tg_send(chat_id: int, text: str) -> None:
    surrogate = str(dynamic_credential_entry(CREDENTIAL_NAME)["surrogate"]).strip()
    req = urllib.request.Request(
        f"https://api.telegram.org/bot{surrogate}/sendMessage",
        data=json.dumps({"chat_id": chat_id, "text": text}).encode(),
        headers={"Content-Type": "application/json"}, method="POST",
    )
    try:
        with OPENER.open(req, timeout=60) as r:
            result = read_json_response(r)
    except urllib.error.HTTPError as e:
        result = json.loads(e.read().decode() or "{}")
    if not result.get("ok"):
        raise RuntimeError(f"sendMessage failed: {result.get('description', 'unknown')}")


def run_once() -> int:
    data = worker("GET", "/admin/outbound")
    sent = 0
    for m in data.get("messages", []):
        try:
            tg_send(m["chat_id"], m["text"])
            worker("POST", "/admin/outbound/ack",
                   {"id": m["id"], "claim_token": m["claim_token"], "ok": True})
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
