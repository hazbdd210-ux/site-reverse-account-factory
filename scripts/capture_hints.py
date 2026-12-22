#!/usr/bin/env python3
"""Print the capture checklist and suggested browser steps for a target URL."""
from __future__ import annotations
import argparse
import sys

CHECKLIST = """
Target: {url}

1. Open the URL in browser_tab with includeNetwork=true
2. Click Get Started / Sign up / Register until auth UI appears
3. If OAuth-only (Google/Microsoft only) → stop pure HTTP path
4. If email form appears:
   - Fill dummy email/password
   - Submit once
   - Dump network requests that look like /auth /signup /register /user
5. Search page source for: turnstile, sitekey, recaptcha, hcaptcha
6. Record:
   - signup URL + method + body keys
   - sitekey
   - verify type (link / otp / none)
7. Feed the table back into site-reverse-account-factory and generate code
"""

def main(argv=None) -> int:
    p = argparse.ArgumentParser(description="Print capture checklist for a site")
    p.add_argument("url", help="Target site URL")
    args = p.parse_args(argv)
    print(CHECKLIST.format(url=args.url.strip()))
    return 0

if __name__ == "__main__":
    sys.exit(main())
