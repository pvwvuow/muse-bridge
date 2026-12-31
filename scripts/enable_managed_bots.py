#!/usr/bin/env python3
"""Enable Bot Management Mode on @Aimuse_Aibot (one-tap personal bots).

- setMySettings {can_manage_bots: true} via Secure Vault surrogate
  (token never extracted/printed).
- Rotates WEBHOOK_SECRET (old value was never stored) and re-registers
  the webhook with allowed_updates [message, managed_bot] so creation
  updates reach the Worker.
Run once; safe to re-run (rotates the webhook secret each time).
"""
import json, os, secrets, subprocess, sys, urllib.request
from pathlib import Path

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import dynamic_credential_entry, read_json_response

ROOT = Path(__file__).resolve().parent.parent
WEBHOOK_URL = "https://muse-bridge.stagmusic4.workers.dev/tg/webhook"


def tg(method, payload):
    surrogate = str(dynamic_credential_entry("custom.muse-iran-bot")["surrogate"]).strip()
    proxy = os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy")
    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler({"https": proxy, "http": proxy} if proxy else {}))
    req = urllib.request.Request(
        f"https://api.telegram.org/bot{surrogate}/{method}",
        data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json"}, method="POST")
    with opener.open(req, timeout=30) as r:
        return read_json_response(r)


def main():
    me = tg("getMe", {})
    print("getMe:", me.get("ok"), (me.get("result") or {}).get("username"))
    settings = tg("setMySettings", {"can_manage_bots": True})
    print("setMySettings can_manage_bots:", settings.get("ok"), settings.get("description", ""))
    if not settings.get("ok"):
        print("BLOCKER: Bot Management Mode could not be enabled via API")
        return 1
    secret = secrets.token_urlsafe(32)
    subprocess.run(["npx", "--yes", "wrangler", "secret", "put", "WEBHOOK_SECRET"],
                   input=secret, text=True, cwd=ROOT, check=True,
                   stdout=subprocess.DEVNULL)
    wh = tg("setWebhook", {"url": WEBHOOK_URL, "secret_token": secret,
                           "allowed_updates": ["message", "managed_bot", "callback_query"]})
    print("setWebhook:", wh.get("ok"), wh.get("description", ""))
    info = tg("getWebhookInfo", {})
    r = info.get("result") or {}
    print("webhook url:", r.get("url"), "allowed:", r.get("allowed_updates"),
          "pending:", r.get("pending_update_count"), "last_error:", r.get("last_error_message"))
    return 0 if wh.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
