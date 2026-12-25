# cf_fetch.py — reuse a cf_clearance cookie with a matching TLS/JA3 fingerprint + HTTP/2.
# pip install curl_cffi
#
# Usage:
#   python cf_fetch.py <url> <cookie_header> <user_agent> [proxy_url]
#
# cf_clearance is bound to (exit IP + UA + TLS fingerprint). Feed the SAME proxy and
# the SAME userAgent that cf-bypass.mjs returned, or Cloudflare re-challenges you.

import sys
from curl_cffi import requests


def fetch(url: str, cookie: str, ua: str, proxy: str | None = None, impersonate: str = "chrome"):
    proxies = {"http": proxy, "https": proxy} if proxy else None
    session = requests.Session(impersonate=impersonate)
    return session.get(
        url,
        headers={
            "User-Agent": ua,
            "Cookie": cookie,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.9",
            "Sec-Fetch-Dest": "document",
            "Sec-Fetch-Mode": "navigate",
            "Sec-Fetch-Site": "none",
            "Sec-Fetch-User": "?1",
            "Upgrade-Insecure-Requests": "1",
        },
        proxies=proxies,
        timeout=30,
        allow_redirects=True,
    )


if __name__ == "__main__":
    if len(sys.argv) < 4:
        print("Usage: python cf_fetch.py <url> <cookie_header> <user_agent> [proxy_url]")
        raise SystemExit(1)
    url, cookie, ua = sys.argv[1], sys.argv[2], sys.argv[3]
    proxy = sys.argv[4] if len(sys.argv) > 4 else None
    for imp in ("chrome", "chrome136", "chrome131", "chrome124"):
        try:
            r = fetch(url, cookie, ua, proxy, impersonate=imp)
            print(f"[{imp}] status={r.status_code} cf-mitigated={r.headers.get('cf-mitigated', '-')}")
            if r.status_code == 200:
                print(r.text[:2000])
                break
        except Exception as e:  # noqa: BLE001
            print(f"[{imp}] error: {e}")
