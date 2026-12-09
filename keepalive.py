#!/usr/bin/env python3
"""يرسل طلبًا وهميًا لموقعك كل 5 دقائق حتى لا ينام على Render.

الاستخدام:
    python keepalive.py https://اسم-موقعك.onrender.com
أو ضع الرابط في متغير:  SITE_URL=https://... python keepalive.py
"""
import os
import sys
import time
import urllib.request
from datetime import datetime

INTERVAL = 5 * 60  # كل 5 دقائق


def ping(url):
    req = urllib.request.Request(url, headers={"User-Agent": "satta-keepalive/1.0"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.status


def main():
    base = (sys.argv[1] if len(sys.argv) > 1 else os.environ.get("SITE_URL", "")).rstrip("/")
    if not base.startswith("http"):
        sys.exit("اكتب رابط الموقع:  python keepalive.py https://اسم-موقعك.onrender.com")
    url = base + "/health"
    print("يعمل... سيزور", url, "كل 5 دقائق. للإيقاف اضغط Ctrl+C")
    while True:
        try:
            status = ping(url)
            print(datetime.now().strftime("%H:%M:%S"), "OK", status, flush=True)
        except Exception as e:  # الموقع قد يكون يستيقظ، سنعيد المحاولة بعد قليل
            print(datetime.now().strftime("%H:%M:%S"), "فشل:", e, flush=True)
            time.sleep(30)
            continue
        time.sleep(INTERVAL)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("\nتم الإيقاف")
