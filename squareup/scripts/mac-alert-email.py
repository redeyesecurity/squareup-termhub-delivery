#!/usr/bin/env python3
"""Email Matt that a Mac launchd job failed (#405). Usage:
  secrets run ai-context -- \
    python3 scripts/mac-alert-email.py "<subject>" < body.txt
The recipient is fixed to matt@redeyesecurity.com; there is no argument for it.
The app password comes from the environment only and is never printed.
Exit 0 and a line "alert email SENT smtp=<code> <response>" on success; exit 1
and "alert email FAILED: <reason>" on any failure. The caller logs it and keeps
its own exit code. Same Gmail SMTP route as ai-context tools/caver-report-email.py.
"""
import os, smtplib, ssl, sys
from email.mime.text import MIMEText

USER = "matt@redeyesecurity.com"
RECIPIENT = USER

def main() -> int:
    # OpenBao ai-context holds the same app password as SMTP_PASSWORD (#410).
    pw = (os.environ.get("REDEYE_GMAIL_APP_PASSWORD") or os.environ.get("SMTP_PASSWORD") or "").replace(" ", "")
    if not pw:
        print("alert email FAILED: neither REDEYE_GMAIL_APP_PASSWORD nor SMTP_PASSWORD in env")
        return 1
    subject = sys.argv[1] if len(sys.argv) > 1 else "SquareUP Mac job alert"
    body = sys.stdin.read()
    msg = MIMEText(body, "plain")
    msg["Subject"] = subject
    msg["From"] = f"SquareUP Mac jobs <{USER}>"
    msg["To"] = RECIPIENT
    try:
        with smtplib.SMTP("smtp.gmail.com", 587, timeout=30) as s:
            s.starttls(context=ssl.create_default_context())
            login = s.login(USER, pw)
            s.mail(USER)
            code, resp = s.rcpt(RECIPIENT)
            if code not in (250, 251):
                print(f"alert email FAILED: rcpt refused {code} {resp.decode(errors='replace')}")
                return 1
            code, resp = s.data(msg.as_string())
            if code != 250:
                print(f"alert email FAILED: data refused {code} {resp.decode(errors='replace')}")
                return 1
            print(f"alert email SENT login={login[0]} smtp={code} {resp.decode(errors='replace')}")
    except Exception as e:  # any failure must be loud in the log, never raise past here
        print(f"alert email FAILED: {type(e).__name__}: {e}".replace(pw, "***"))
        return 1
    return 0

if __name__ == "__main__":
    sys.exit(main())
