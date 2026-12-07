#!/usr/bin/env python3
"""Email Matt the sprint-closed report, once per sprint (#414, SQ-1812). Usage:
  secrets run ai-context -- \
    python3 scripts/sprint-report-mail.py <sprint_id> [--dry-run]

Run by the pm_sidecar after it completes a sprint. Same Gmail SMTP route and
fixed recipient as scripts/mac-alert-email.py; the app password comes from the
environment only (REDEYE_GMAIL_APP_PASSWORD, or SMTP_PASSWORD as OpenBao names
it) and is never printed. SQUAREUP_KEY must be set; SQUAREUP_URL defaults to
https://squareup.etairos.ai.

Order, and why:
  1. GET /sprints/{id}/report.html. Nothing is stamped if the report cannot
     even be rendered.
  2. POST /sprints/{id}/report-sent, the once-only stamp. 409
     report_already_sent means it went out already: exit 0 and send nothing.
  3. Send the HTML over SMTP.
  4. If the send failed, DELETE /sprints/{id}/report-sent so a retry is not
     refused, and exit 1.

--dry-run does step 1 only and writes the HTML to stdout: no stamp, no email.

curl, not urllib, for every SquareUP call: Cloudflare refuses urllib's default
User-Agent with a 403 that reads exactly like a revoked key. The key reaches
curl on stdin as a config line, so it is never in argv (visible in ps) and
never in a file.
"""
from __future__ import annotations  # /usr/bin/python3 on the Mac is 3.9: the sidecar runs this with it
import json, os, smtplib, ssl, subprocess, sys
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText

USER = "matt@redeyesecurity.com"
RECIPIENT = USER


def api(method: str, path: str) -> tuple[int, str]:
    base = os.environ.get("SQUAREUP_URL", "https://squareup.etairos.ai").rstrip("/")
    key = os.environ.get("SQUAREUP_KEY", "")
    config = f'header = "Authorization: Bearer {key}"\n'
    out = subprocess.run(
        ["curl", "-s", "-K", "-", "-X", method, "-w", "\n%{http_code}", f"{base}/api/v1{path}"],
        input=config, capture_output=True, text=True, timeout=120,
    )
    body, _, code = out.stdout.rpartition("\n")
    return (int(code) if code.isdigit() else 0), body


def send(subject: str, html: str, pw: str) -> str | None:
    """None on success, the reason on failure."""
    msg = MIMEMultipart("alternative")
    msg["Subject"] = subject
    msg["From"] = f"SquareUP <{USER}>"
    msg["To"] = RECIPIENT
    msg.attach(MIMEText(f"{subject}\n\nThis report is HTML; open it in a mail client that shows HTML.", "plain"))
    msg.attach(MIMEText(html, "html", "utf-8"))
    try:
        with smtplib.SMTP("smtp.gmail.com", 587, timeout=30) as s:
            s.starttls(context=ssl.create_default_context())
            s.login(USER, pw)
            s.mail(USER)
            code, resp = s.rcpt(RECIPIENT)
            if code not in (250, 251):
                return f"rcpt refused {code} {resp.decode(errors='replace')}"
            code, resp = s.data(msg.as_string())
            if code != 250:
                return f"data refused {code} {resp.decode(errors='replace')}"
    except Exception as e:  # any failure must be loud in the log, never raise past here
        return f"{type(e).__name__}: {e}".replace(pw, "***")
    return None


def main() -> int:
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    dry = "--dry-run" in sys.argv[1:]
    if len(args) != 1:
        print(__doc__)
        return 2
    sprint = args[0]
    if not os.environ.get("SQUAREUP_KEY"):
        print("sprint report FAILED: SQUAREUP_KEY not in env")
        return 1

    code, html = api("GET", f"/sprints/{sprint}/report.html")
    if code != 200 or "<html" not in html:
        print(f"sprint report FAILED: report.html answered {code}: {html[:200]}")
        return 1
    if dry:
        sys.stdout.write(html)
        return 0

    pw = (os.environ.get("REDEYE_GMAIL_APP_PASSWORD") or os.environ.get("SMTP_PASSWORD") or "").replace(" ", "")
    if not pw:
        print("sprint report FAILED: neither REDEYE_GMAIL_APP_PASSWORD nor SMTP_PASSWORD in env")
        return 1

    code, body = api("POST", f"/sprints/{sprint}/report-sent")
    if code == 409 and "report_already_sent" in body:
        print(f"sprint report SKIPPED: {sprint} was already sent")
        return 0
    if code != 200:
        print(f"sprint report FAILED: could not take the send stamp, {code}: {body[:200]}")
        return 1
    subject = json.loads(body).get("subject") or "Sprint closed"

    reason = send(subject, html, pw)
    if reason:
        rc, rb = api("DELETE", f"/sprints/{sprint}/report-sent")
        print(f"sprint report FAILED: {reason}; stamp released={rc == 200} ({rc})")
        return 1
    print(f"sprint report SENT {sprint}: {subject}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
