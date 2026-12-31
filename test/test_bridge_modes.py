#!/usr/bin/env python3
"""Default no-code + optional strict OTP tests."""
import importlib.util, os, sys, tempfile
os.environ["MUSE_BRIDGE_CONFIG_DIR"]=tempfile.mkdtemp(prefix="modes-")
spec=importlib.util.spec_from_file_location("bridge",os.path.join(os.path.dirname(__file__),"..","user-package","bridge.py"))
b=importlib.util.module_from_spec(spec);spec.loader.exec_module(b)
fails=[]
def check(n,c):
 print(("PASS " if c else "FAIL ")+n)
 if not c:fails.append(n)
r=b.verify_message_ex("سلام، تسته");check("default plain ok",r["ok"] and r["via"]=="paired")
# strict on via command (prints codes; capture by generating directly equivalent)
codes=b.generate_batch();st=b._load_otp();st["strict"]=True;b._save_otp(st)
r=b.verify_message_ex("plain strict");check("strict plain rejected",not r["ok"])
r=b.verify_message_ex(codes[0]+" task");check("strict code ok",r["ok"] and r["text"]=="task")
r=b.verify_message_ex(codes[0]+" replay");check("strict replay rejected",not r["ok"])
r=b.verify_message_ex("plain after code");check("strict no session",not r["ok"])
b.cmd_strict("off")
r=b.verify_message_ex("plain again");check("strict off plain ok",r["ok"])
print(f"\n{len(fails)} failures" if fails else "\nall mode tests passed");sys.exit(1 if fails else 0)
