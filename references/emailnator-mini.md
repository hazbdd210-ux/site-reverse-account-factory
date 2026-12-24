# Emailnator mini client (default temp mail)

Base: https://www.emailnator.com

## Endpoints used

- POST /api/generate-email  body: {"ids": [1,2,3,8]}
  - 1=domain, 2=plusGmail, 3=dotGmail, 8=googlemail
- POST /api/message-list   body: {"email": "...", "limit": 20}
- GET  /api/message/{id}

## Cookie handling

Store Set-Cookie from first response; send Cookie header on later calls.

## wait_for_message

- Optional skip_existing set of message ids, or `known_ids=<ids captured BEFORE triggering
  the email/register>` — prefer `known_ids`: a snapshot taken after send-otp can skip a code
  that arrived before the first poll (nanobanana3 bug) and `skip_existing=False` can return
  an old/ad message (protoface/nanobanana/veo3 all fixed this way)
- Poll every `interval` until timeout
- Soft filter on subject/from via `contains`
- Return first new message dict or None

## Extraction helpers

```python
_LINK_RE = re.compile(r"https?://[^\s\"'<>]+(?:verify|confirm|activation|token|auth)[^\s\"'<>]*", re.I)
_CODE_RE = re.compile(r"(?<![\d.])(\d{4,8})(?![\d.])")
```

Prefer code near keywords (code|otp|pin|verify|confirm|كود|رمز).

## Hardened client behaviour (from live runs)

- **Proxy fallback**: try the proxy opener first; on proxy-level failures (URLError / timeout /
  OSError, or HTTP 407/502/504) switch to a direct opener and log
  `[emailnator] proxy failed ...; switching to direct`. Do NOT fall back on a target 4xx/5xx
  answer (429/500 from Emailnator itself) — re-raise it. Close the old opener when switching;
  keep using direct for that client instance.
- **Transient 503** on `/api/message-list` (or message fetch): log and keep
  polling next interval instead of aborting the account.
- **Rejected domains**: if signup answers `DISPOSABLE_EMAIL`, `INVALID_EMAIL`,
  `Invalid email` or `not accepted`, generate a fresh address (up to 5 tries)
  and retry the OTP request. Type `2` (plusGmail, `+tag`) is rejected by sites
  that ban plus tags (protoface: "Please use an email address without a plus
  tag"). DotGmail (`3`) is NOT universally rejected — protoface accepts
  `[DOT_GMAIL, DOMAIN]` (`[3,1]`, the protoface client default). Start with
  `[3,1]` and fall back to `[1]` (domain) when a site rejects the address.
- **Duplicate message / resend**: keep message ids you've already consumed so
  a resend doesn't re-read the old OTP; if the site says `OTP_EXPIRED` /
  `INVALID_OTP`, resend once and wait for a new message id.
- Subject formats vary (`"<code> is your <site> sign-in code"`); don't hardcode
  the site name — extract via keyword-near regex + HTML-stripped 6-digit
  fallback.
- Message list entry usually exposes `id` + `subject`; fetch the body via
  `GET /api/message/{id}` and keep the raw HTML for debugging.



> See `emailnator-full-client.md` for the full EmailnatorClient (v1.0): type ids
> 1/2/3/8, locked/ad rows, retries, CLI and wiring examples. Prefer the full
> client whenever the site rejects disposable TLDs (mail.tm etc.).
