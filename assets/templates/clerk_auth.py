#!/usr/bin/env python3
"""Clerk frontend-API helper built from the documented HTTP protocol.

Protocol summary (read-only probe verified 2026-12-25 on chat.together.ai):
  * Every call carries ``?_clerk_js_version=<js_version>`` except the handshake.
  * ``GET /v1/client`` creates/reads the Clerk client object and sets ``__client``,
    ``__client_uat`` (plus an instance-suffixed twin), and Cloudflare cookies.
  * Password sign-in and optional email-code second factor advance through
    ``/v1/client/sign_ins``, then ``/v1/client/sessions/{sid}/touch`` and
    ``/tokens``, then ``/v1/client/handshake``.

Read-only live checks: ``client()`` returned the documented key set; ``handshake()``
returned ``False`` when signed out. Sign-in, OTP and token minting were NOT
exercised with live credentials on this host.

Secrets: never commit the cookie jar; jars are written with mode 0600.
"""
from __future__ import annotations

import http.cookiejar
import json
import os
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

BROWSER_HEADERS = {
    "accept": "application/json",
    "accept-language": "en-US,en;q=0.9",
    "accept-encoding": "identity",
    "user-agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36"
    ),
    "sec-ch-ua": '"Not-A.Brand";v="24", "Chromium";v="146"',
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": '"Windows"',
    "sec-fetch-site": "same-site",
    "sec-fetch-mode": "cors",
    "sec-fetch-dest": "empty",
}

# Cookie attributes that are not cookie name/value pairs in a pasted Cookie header.
HEADER_ATTRIBUTES = frozenset({
    "path", "domain", "expires", "max-age", "secure", "httponly",
    "samesite", "priority", "partitioned",
})


class ClerkError(Exception):
    """Clerk returned an error or an unusable response."""


class VerificationNeeded(Exception):
    """Clerk requires an email code to finish the sign-in."""

    def __init__(self, attempt_id: str, status: str, strategy: str = "email_code"):
        super().__init__(f"Verification code required ({status})")
        self.attempt_id = attempt_id
        self.status = status
        self.strategy = strategy


def _cookie(name: str, value: str, domain: str) -> http.cookiejar.Cookie:
    return http.cookiejar.Cookie(
        version=0, name=name, value=value, port=None, port_specified=False,
        domain=domain, domain_specified=True, domain_initial_dot=domain.startswith("."),
        path="/", path_specified=True, secure=True, expires=None, discard=True,
        comment=None, comment_url=None, rest={}, rfc2109=False,
    )


def _response_object(payload):
    """Clerk sometimes wraps the entity in ``{"response": ...}``."""
    if isinstance(payload, dict) and isinstance(payload.get("response"), dict):
        return payload["response"]
    return payload if isinstance(payload, dict) else {}


def _extract_client(payload) -> dict:
    if not isinstance(payload, dict):
        return {}
    for container in (payload, payload.get("meta"), _response_object(payload)):
        if not isinstance(container, dict):
            continue
        cand = container.get("client")
        if isinstance(cand, dict):
            return cand
        if container.get("object") == "client":
            return container
    return {}


def _extract_sign_in(payload) -> dict:
    obj = _response_object(payload)
    if str(obj.get("object", "")).startswith("sign_in"):
        return obj
    candidate = _extract_client(payload).get("sign_in")
    return candidate if isinstance(candidate, dict) else {}


def _first_error(payload, fallback: str) -> str:
    errs = payload.get("errors") if isinstance(payload, dict) else None
    if isinstance(errs, list) and errs and isinstance(errs[0], dict):
        return str(errs[0].get("long_message") or errs[0].get("message") or fallback)
    return fallback


class ClerkSession:
    """Small stateful client for one Clerk frontend API.

    ``app_origin`` is the site origin that owns the session cookies;
    ``clerk_origin`` is the Clerk frontend API host.
    """

    def __init__(
        self,
        app_origin: str,
        clerk_origin: str,
        cookie_file: str | os.PathLike | None = None,
        js_version: str = "5.0.0",
        api_version: str = "2025-11-10",
        log=lambda msg: None,
        max_first_factor_hops: int = 2,
    ):
        self.app_origin = app_origin.rstrip("/")
        self.clerk_origin = clerk_origin.rstrip("/")
        self.js_version = js_version
        self.api_version = api_version
        self.log = log
        self.max_first_factor_hops = max_first_factor_hops
        self.cookie_file = Path(cookie_file) if cookie_file else None
        self.cookies = http.cookiejar.MozillaCookieJar(
            str(self.cookie_file) if self.cookie_file else None
        )
        if self.cookie_file:
            try:
                self.cookies.load(ignore_discard=True, ignore_expires=True)
            except (OSError, http.cookiejar.LoadError):
                pass
        self._http = urllib.request.build_opener(
            urllib.request.HTTPCookieProcessor(self.cookies),
            urllib.request.HTTPRedirectHandler(),
        )

    # ---------- cookie helpers ----------
    @staticmethod
    def _domain_matches(host: str, cookie_domain: str) -> bool:
        d = (cookie_domain or "").lstrip(".").lower()
        h = (host or "").lower()
        return not d or h == d or h.endswith("." + d)

    def _host_of(self, url: str | None) -> str:
        return urllib.parse.urlsplit(url or self.app_origin).hostname or ""

    def cookie(self, name: str, for_url: str | None = None):
        host = self._host_of(for_url)
        for item in self.cookies:
            if item.name == name and self._domain_matches(host, item.domain):
                return item.value
        return None

    def put_cookie(self, name: str, value: str, for_url: str | None = None):
        host = self._host_of(for_url)
        if not host:
            raise ClerkError("cannot determine cookie domain")
        domain = host if host.count(".") < 2 else "." + host
        for old in [c for c in self.cookies if c.name == name and self._domain_matches(host, c.domain)]:
            self.cookies.clear(old.domain, old.path, old.name)
        self.cookies.set_cookie(_cookie(name, value, domain))

    def import_cookie_header(self, value: str, for_url: str | None = None):
        """Import a pasted ``Cookie`` header (leading ``Cookie:`` is tolerated)."""
        cleaned = (value or "").replace("\n", ";").strip()
        if cleaned.lower().startswith("cookie:"):
            cleaned = cleaned[7:]
        for chunk in cleaned.split(";"):
            name, sep, val = chunk.strip().partition("=")
            if not sep or not name:
                continue
            name = name.strip()
            if name.lower() in HEADER_ATTRIBUTES:
                continue
            self.put_cookie(name, val.strip(), for_url)

    def persist(self) -> bool:
        if not self.cookie_file:
            return False
        self.cookie_file.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.cookie_file.with_name(self.cookie_file.name + ".tmp")
        self.cookies.save(str(tmp), ignore_discard=True, ignore_expires=True)
        os.replace(tmp, self.cookie_file)
        try:
            os.chmod(self.cookie_file, 0o600)
        except OSError:
            pass
        return True

    # ---------- transport ----------
    def _request(self, method: str, path: str, form: dict | None = None, **extra_headers: str):
        sep = "&" if "?" in path else "?"
        url = f"{self.clerk_origin}{path}{sep}_clerk_js_version={urllib.parse.quote(self.js_version)}"
        headers = dict(BROWSER_HEADERS)
        headers["origin"] = self.app_origin
        headers["referer"] = self.app_origin + "/"
        headers.update(extra_headers)
        body = None
        if form is not None:
            body = urllib.parse.urlencode(form).encode()
            headers["content-type"] = "application/x-www-form-urlencoded"
        req = urllib.request.Request(url, data=body, method=method, headers=headers)
        try:
            with self._http.open(req, timeout=45) as resp:
                raw = resp.read()
        except urllib.error.HTTPError as exc:
            raw = exc.read()
            try:
                err = json.loads(raw)
            except ValueError:
                err = {}
            raise ClerkError(_first_error(err, f"Clerk request failed ({exc.code}).")) from None
        except urllib.error.URLError as exc:
            raise ClerkError(f"Could not reach Clerk: {exc.reason}") from None
        if not raw:
            return {}
        try:
            return json.loads(raw)
        except ValueError:
            return {}

    # ---------- client / sign-in ----------
    def get_client(self) -> dict:
        payload = self._request("GET", "/v1/client")
        client = _extract_client(payload)
        return client or _response_object(payload)

    def _session_id_from(self, sign_in: dict, client: dict) -> str | None:
        for candidate in (
            sign_in.get("created_session_id"),
            client.get("last_active_session_id"),
            client.get("first_session_id"),
        ):
            if candidate:
                return str(candidate)
        for entry in client.get("sessions") or []:
            if isinstance(entry, dict) and entry.get("id"):
                return str(entry["id"])
        return None

    def _send_code(self, attempt_id: str, strategy: str):
        try:
            self._request(
                "POST", f"/v1/client/sign_ins/{attempt_id}/prepare_second_factor",
                {"strategy": strategy},
            )
        except ClerkError as exc:
            self.log(f"warning: could not request the verification code ({exc})")

    def _follow_sign_in(self, payload: dict, hops: int = 0) -> dict:
        """Advance the sign-in state machine until complete or a code is needed."""
        if hops > self.max_first_factor_hops:
            raise ClerkError("too many first-factor hops; check the sign-in status")
        client = _extract_client(payload)
        state = _extract_sign_in(payload)
        status = state.get("status") or ""
        attempt_id = state.get("id") or ""

        if status == "complete":
            sid = self._session_id_from(state, client)
            if not sid:
                raise ClerkError("sign-in completed but no session id was returned")
            return self.activate(sid)

        if status == "needs_first_factor":
            strategies = {
                f.get("strategy")
                for f in (state.get("supported_first_factors") or [])
                if isinstance(f, dict)
            }
            if "password" not in strategies:
                raise ClerkError("password is not an accepted first factor for this account")
            if not attempt_id:
                raise ClerkError("needs_first_factor but no sign-in attempt id")
            nxt = self._request(
                "POST", f"/v1/client/sign_ins/{attempt_id}/attempt_first_factor",
                {"strategy": "password"},
            )
            return self._follow_sign_in(nxt, hops + 1)

        if status in ("needs_second_factor", "needs_client_trust"):
            if not attempt_id:
                raise ClerkError(f"{status} but no sign-in attempt id")
            self._send_code(attempt_id, "email_code")
            raise VerificationNeeded(attempt_id, status)

        raise ClerkError(f"unexpected sign-in status: {status or 'empty'}")

    def sign_in_with_password(self, identifier: str, password: str) -> dict:
        payload = self._request(
            "POST", "/v1/client/sign_ins",
            {"identifier": identifier, "password": password},
        )
        return self._follow_sign_in(payload)

    def submit_email_code(self, attempt_id: str, code: str) -> dict:
        payload = self._request(
            "POST", f"/v1/client/sign_ins/{attempt_id}/attempt_second_factor",
            {"strategy": "email_code", "code": code},
        )
        return self._follow_sign_in(payload)

    def activate(self, session_id: str) -> dict:
        """Touch the session, ensure ``__session`` exists, then run the handshake."""
        for path in (f"/v1/client/sessions/{session_id}/touch", "/v1/client"):
            try:
                self._request("POST" if path.endswith("/touch") else "GET", path)
            except ClerkError as exc:
                self.log(f"warning: {path} failed ({exc})")
        if not self.cookie("__session", self.app_origin):
            self._mint_session_cookie(session_id)
        reached = self.handshake()
        if not reached:
            raise ClerkError("handshake did not complete; session cookies may be incomplete")
        return {"session_id": session_id, "handshake": reached}

    def _mint_session_cookie(self, session_id: str):
        try:
            data = _response_object(
                self._request("POST", f"/v1/client/sessions/{session_id}/tokens")
            )
        except ClerkError as exc:
            self.log(f"warning: could not mint session token ({exc})")
            return
        token = data.get("token") if isinstance(data.get("token"), dict) else {}
        jwt = data.get("jwt") or token.get("jwt")
        if jwt:
            self.put_cookie("__session", str(jwt), self.app_origin)
            self.persist()

    def handshake(self) -> bool:
        """Follow Clerk's handshake redirect chain; report whether a session is live."""
        redirect = self.app_origin + "/"
        url = (
            f"{self.clerk_origin}/v1/client/handshake"
            f"?redirect_url={urllib.parse.quote(redirect, safe='')}"
            f"&__clerk_api_version={urllib.parse.quote(self.api_version)}"
            f"&suffixed_cookies=false"
        )
        headers = {
            "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            **{k: v for k, v in BROWSER_HEADERS.items() if k == "accept-language" or k == "accept-encoding" or k.startswith("sec-ch-ua") or k == "user-agent"},
        }
        reached = False
        for _ in range(5):
            req = urllib.request.Request(url, headers=headers)
            try:
                with self._http.open(req, timeout=45) as resp:
                    resp.read()
                reached = True
                break
            except urllib.error.HTTPError as exc:
                loc = exc.headers.get("Location")
                if not loc:
                    break
                url = urllib.parse.urljoin(url, loc)
            except urllib.error.URLError:
                break
        if reached:
            self.persist()
        uat = self.cookie("__client_uat", self.app_origin)
        signed_in = self.cookie("__session", self.app_origin) is not None
        return bool(reached and (signed_in or uat not in (None, "0", 0)))

    def session_is_active(self) -> bool:
        if not self.cookie("__session", self.app_origin):
            return False
        try:
            client = self.get_client()
        except ClerkError:
            return False
        if not client:
            return False
        if client.get("last_active_session_id") or client.get("first_session_id"):
            return True
        return any(
            isinstance(s, dict) and s.get("status") == "active"
            for s in (client.get("sessions") or [])
        )


if __name__ == "__main__":
    import argparse

    ap = argparse.ArgumentParser(description="Clerk frontend-API probe / sign-in helper")
    ap.add_argument("--app", required=True, help="Application origin, e.g. https://target.example")
    ap.add_argument("--clerk", required=True, help="Clerk frontend API origin")
    ap.add_argument("--jar", default="clerk_cookies.txt")
    ap.add_argument("--email")
    ap.add_argument("--password-env", default="CLERK_PASSWORD")
    args = ap.parse_args()

    session = ClerkSession(args.app, args.clerk, cookie_file=args.jar)
    try:
        client_info = session.get_client()
        print("client keys:", sorted(client_info.keys()))
        if args.email:
            pwd = os.environ.get(args.password_env, "")
            if not pwd:
                raise SystemExit(f"set {args.password_env}")
            try:
                print("sign-in:", session.sign_in_with_password(args.email, pwd))
            except VerificationNeeded as need:
                print("verification needed:", need.status)
                code = input("code: ").strip()
                print("sign-in:", session.submit_email_code(need.attempt_id, code))
        else:
            print("handshake:", session.handshake(), "session active:", session.session_is_active())
        print("cookies:", [(c.name, c.domain) for c in session.cookies])
    except ClerkError as exc:
        raise SystemExit(f"Clerk error: {exc}")
