# Emailnator full client (v1.0) — default temp mail for sites that block disposable TLDs

The full `EmailnatorClient` (stdlib only, ~1000 lines with CLI) replaced the
mini client for protoface: mail.tm (`euploading.com`) was rejected with
`email_not_allowed`, while Emailnator's domain addresses (`@tmpmailtor.com`,
`@psnator.com`, `@smartnator.com`) passed.

## API

- `POST /api/generate-email {"ids":[...]}` → `{"email","type","email_type_id"}`
  - `1` DOMAIN, `2` PLUS_GMAIL, `3` DOT_GMAIL, `8` GOOGLEMAIL (type ids can be
    combined in one call: `[1,2,3,8]`).
  - `2` returns real Gmail aliases `user+tag@gmail.com` — **sites that reject
    "+tag" (protoface: "Please use an email address without a plus tag") must
    use `3`/`1`** (dot-gmail / domain).
  - If the site rejects one domain, try another type; domains rotate over time.
- `POST /api/message-list {"email","limit"}` → `{"messages":[{id,from,subject,
  timestamp,time_ago,locked}],"message_count","message_limit"}`.
  - `ADSVPN` row is an ad — ignore it.
  - `locked` = older than 24h (premium) — skip with `ignore_locked`.
- `GET /api/message/{id}` → `{id,from,subject,date,content(html),has_attachments}`
  - `html_to_text()` strips script/style/tags and unescapes entities.
  - `extract_codes(text)` → codes near keywords (`code|otp|pin|token|passcode|
    كود|رمز`), then bare 4-8 digit lines, then any 4-8 digits.
- `POST /api/extend-email {"email"}` → +10 min; local addresses
  `@tmpnator.live` can be created without an API call (`ten` subcommand).
- `POST /api/generate-bulk-email {"ids","count"}` (max 100).
- `DELETE /api/delete-message/{id}`.

## Client behaviour

- Keeps its own cookie jar (`Set-Cookie` from responses).
- Retries 408/425/429/5xx/network with exponential backoff
  (`retries=3, backoff=1.2`), raises `RateLimited` / `MessageNotFound` (404) /
  `ApiError`; `_parse` also raises on `{"status":"error"}`.
- `wait_for_message(email, timeout, interval, contains, skip_existing, ...)`
  polls `message_list` and returns the first NEW message matching subject/from
  substring; `wait_for_code()` returns `(code, detail)`.
- `headers`: `Origin`/`Referer` = base, UA Chrome; POST bodies are JSON.

## CLI (handy for live probing)

```
python emailnator.py ping                 # connectivity+latency, sample address
python emailnator.py generate --types dotGmail
python emailnator.py list EMAIL@x
python emailnator.py read MESSAGE_ID
python emailnator.py wait EMAIL --contains protoface --extract-code
```

## Wiring into a creator

- `protoface_auto_accounts.py`: `mail = EmailnatorClient()`;
  `email = mail.generate_email(_email_type_list(email_types)).email` (default
  `[DOT_GMAIL, DOMAIN]`); after signup `msg = mail.wait_for_message(email,
  contains="protoface", skip_existing=True)`; `d = mail.get_message(msg.id)`;
  `code = d.codes[0] or extract_code(d.subject + d.text)`.
  **2026-12-23 hardening (Worker flow):** snapshot the inbox message ids BEFORE
  `register` and ignore them afterwards (dot-gmail/domain inboxes can hold older
  protoface mails with stale codes), collect every 6-digit candidate from the new
  protoface mail(s) (keyword-adjacent first, then all), and try `POST
  /api/auth/confirm` with each until it returns confirmed — otherwise you get
  `confirm failed: That confirmation code is incorrect.` (The verification body
  can contain other 6-digit numbers.)
- `protoface_pipeline.py`: if no `--email`, generate via Emailnator, then wait
  for `contains="protoface"` and read the code from `d.codes`.
- Verification mail example: subject `Verify your Protoface email`, from
  `"Protoface" <no-reply@notify.protoface.com>`, body `Your Protoface
  verification code is 123456.`
- Confirmation can need an API call, not a link: `POST /api/auth/confirm
  {email, code}` → `{"confirmed":true}`.
