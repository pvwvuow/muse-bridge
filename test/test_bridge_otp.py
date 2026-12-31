#!/usr/bin/env python3
"""OTP guard tests: valid, wrong, replay, missing, lockout, refill."""
import importlib.util
import os
import sys
import tempfile

os.environ["MUSE_BRIDGE_CONFIG_DIR"] = tempfile.mkdtemp(prefix="otp-test-")
spec = importlib.util.spec_from_file_location(
    "bridge", os.path.join(os.path.dirname(__file__), "..", "user-package", "bridge.py"))
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)

fails = []
def check(name, cond):
    print(("PASS " if cond else "FAIL ") + name)
    if not cond:
        fails.append(name)

# Default no-code mode: plain accepted (pairing binds account)
r = bridge.verify_message_ex("hello, no code")
check("default plain accepted", r["ok"] and r["via"] == "paired")

codes = bridge.generate_batch()
st = bridge._load_otp(); st["strict"] = True; bridge._save_otp(st)
check("batch size 100 unique", len(codes) == 100 and len(set(codes)) == 100)
check("otp file mode 600", oct(os.stat(bridge.OTP_FILE).st_mode)[-3:] == "600")
raw = open(bridge.OTP_FILE).read()
check("no plaintext codes stored", all(c not in raw for c in codes))

# Missing code
ok, reason, rem = bridge.verify_message("just do it, trust me")
check("missing rejected", not ok and reason == "otp_missing" and rem == 100)

# Valid (case-insensitive), text stripped of code
ok, task, rem = bridge.verify_message(codes[0].lower() + " remind me at 9")
check("valid accepted + stripped", ok and task == "remind me at 9" and rem == 99)

# Replay same code
ok, reason, _ = bridge.verify_message(codes[0] + " again")
check("replay rejected", not ok and reason == "otp_reused")

# Wrong codes + lockout after 5
for i in range(5):
    ok, reason, _ = bridge.verify_message("ZZZZ-ZZZZ forged")
check("wrong rejected", not ok and reason == "otp_wrong")
ok, reason, _ = bridge.verify_message(codes[1] + " legit but locked")
check("lockout after 5 wrong", not ok and reason == "otp_locked")

# Refill invalidates old batch, clears lock
codes2 = bridge.generate_batch()
ok, reason, _ = bridge.verify_message(codes[2] + " old batch")
check("old batch invalid after refill", not ok and reason == "otp_wrong")
ok, task, rem = bridge.verify_message(codes2[0] + "\nmultiline task")
check("new batch works, newline format", ok and task == "multiline task" and rem == 99)

print(f"\n{len(fails)} failures" if fails else "\nall OTP tests passed")
sys.exit(1 if fails else 0)
