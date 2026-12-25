#!/usr/bin/env python3
"""Minimal Clerk authentication client (cookie jar + sign-in + email OTP).

Reverse-engineered from an audited Together CLI (2026-12-25).
Live-verified 2026-12-25 with a read-only probe of chat.together.ai:
  * GET /v1/client returns a client object, sets `__client` (clerk host),
    `__client_uat` + suffixed copy (app domain), Cloudflare `__cf_bm`/`_cfuvid`.
  * handshake() without a session returns False (no `__session` cookie yet).
Code-only (not live-tested with credentials on this host):
  * POST /v1/client/sign_ins, attempt_first_factor, prepare/attempt_second_factor,
    sessions/{id}/touch, sessions/{id}/tokens.
Sign-up is NOT implemented here; capture the target's sign-up endpoints if needed.

Secrets: never commit the cookie jar or tokens; jars are written with mode 0600.
"""
from __future__ import annotations

import http.cookiejar
import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36"
)


class ClerkError(Exception):
    pass


class NeedCode(Exception):
    def __init__(self, attempt_id: str, strategy: str, status: str, hint: str = ""):
        super().__init__(hint or "Verification code required")
        self.attempt_id = attempt_id
        self.strategy = strategy
        self.status = status
        self.hint = hint


def _make_cookie(name: str, value: str, domain: str, path: str = "/", secure: bool = True):
    return http.cookiejar.Cookie(
        version=0, name=name, value=value, port=None, port_specified=False,
        domain=domain, domain_specified=domain.startswith("."),
        domain_initial_dot=domain.startswith("."), path=path, path_specified=True,
        secure=secure, expires=None, discard=True, comment=None, comment_url=None,
        rest={}, rfc2109=False,
    )


def _unwrap(data):
    if isinstance(data, dict) and isinstance(data.get("response"), dict):
        return data["response"]
    return data


def _client_of(data) -> dict:
    if not isinstance(data, dict):
        return {}
    if isinstance(data.get("client"), dict):
        return data["client"]
    meta = data.get("meta")
    if isinstance(meta, dict) and isinstance(meta.get("client"), dict):
        return meta["client"]
    resp = _unwrap(data)
    if isinstance(resp, dict):
        if isinstance(resp.get("client"), dict):
            return resp["client"]
        if resp.get("object") == "client":
            return resp
    return {}


def _sign_in_of(data) -> dict:
    if not isinstance(data, dict):
        return {}
    resp = _unwrap(data)
    if isinstance(resp, dict) and str(resp.get("object", "")).startswith("sign_in"):
        return resp
    sia = _client_of(data).get("sign_in")
    return sia if isinstance(sia, dict) else {}


def _error_text(data, fallback: str) -> str:
    if isinstance(data, dict):
        errs = data.get("errors")
        if isinstance(errs, list) and errs and isinstance(errs[0], dict):
            return errs[0].get("long_message") or errs[0].get("message") or fallback
    return fallback


class ClerkAuth:
    def __init__(
        self,
        app_origin: str,
        clerk_origin: str,
        jar_path: str | os.PathLike | None = None,
        js_version: str = "5.0.0",
        api_version: str = "2025-11-10",
        log=print,
    ):
        self.app_origin = app_origin.rstrip("/")
        self.clerk_origin = clerk_origin.rstrip("/")
        self.js_version = js_version
        self.api_version = api_version
        self.log = log
        self.jar_path = Path(jar_path) if jar_path else None
        self.jar = http.cookiejar.MozillaCookieJar(str(self.jar_path) if self.jar_path else None)
        if self.jar_path:
            try:
                self.jar.load(ignore_discard=True, ignore_expires=True)
            except (OSError, http.cookiejar.LoadError):
                pass
        self.opener = urllib.request.build_opener(
            urllib.request.HTTPCookieProcessor(self.jar),
            urllib.request.HTTPRedirectHandler(),
        )

    # ---------- cookies ----------
    def _host(self, url: str | None = None) -> str:
        return urllib.parse.urlsplit(url or self.app_origin).hostname or ""

    @staticmethod
    def _matches(host: str, domain: str) -> bool:
        d = (domain or "").lstrip(".").lower()
        h = (host or "").lower()
        return not d or h == d or h.endswith("." + d)

    def cookie_value(self, name: str, url: str | None = None):
        host = self._host(url)
        for c in self.jar:
            if c.name == name and self._matches(host, c.domain):
                return c.value
        return None

    def set_cookie(self, name: str, value: str, url: str | None = None):
        host = self._host(url)
        if not host:
            raise ClerkError("Cannot determine cookie host")
        domain = host if host.count(".") < 2 else "." + host
        for old in [c for c in self.jar if c.name == name and self._matches(host, c.domain)]:
            self.jar.clear(old.domain, old.path, old.name)
        self.jar.set_cookie(_make_cookie(name, value, domain))

    def add_cookie_header(self, raw: str, url: str | None = None):
        """Import a pasted `Cookie:` header value (`a=b; c=d`)."""
        for part in (raw or "").replace("\n", ";").split(";"):
            if "=" not in part:
                continue
            name, _, value = part.strip().partition("=")
            if name and name.lower() not in {"path", "domain", "expires", "max-age", "secure", "httponly", "samesite"}:
                self.set_cookie(name.strip(), value.strip(), url)

    def save(self):
        if not self.jar_path:
            return
        self.jar_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.jar_path.with_name(self.jar_path.name + ".tmp")
        self.jar.save(str(tmp), ignore_discard=True, ignore_expires=True)
        os.replace(tmp, self.jar_path)
        try:
            os.chmod(self.jar_path, 0o600)
        except OSError:
            pass

    # ---------- HTTP ----------
    def _call(self, method: str, path: str, data: dict | None = None, timeout: int = 45):
        sep = "&" if "?" in path else "?"
        url = f"{self.clerk_origin}{path}{sep}_clerk_js_version={urllib.parse.quote(self.js_version)}"
        body = None
        headers = {
            "accept": "application/json",
            "accept-language": "en-US,en;q=0.9",
            "accept-encoding": "identity",
            "user-agent": _UA,
            "sec-ch-ua": '"Not-A.Brand";v="24", "Chromium";v="146"',
            "sec-ch-ua-mobile": "?0",
            "sec-ch-ua-platform": '"Windows"',
            "origin": self.app_origin,
            "referer": self.app_origin + "/",
            "sec-fetch-site": "same-site",
            "sec-fetch-mode": "cors",
            "sec-fetch-dest": "empty",
        }
        if data is not None:
            body = urllib.parse.urlencode(data).encode()
            headers["content-type"] = "application/x-www-form-urlencoded"
        req = urllib.request.Request(url, data=body, method=method, headers=headers)
        try:
            with self.opener.open(req, timeout=timeout) as resp:
                raw = resp.read()
        except urllib.error.HTTPError as exc:
            raw = exc.read()
            try:
                payload = json.loads(raw)
            except ValueError:
                payload = {}
            raise ClerkError(_error_text(payload, f"Clerk request failed ({exc.code}).")) from None
        except urllib.error.URLError as exc:
            raise ClerkError(f"Could not reach Clerk: {exc.reason}") from None
        if not raw:
            return {}
        try:
            return json.loads(raw)
        except ValueError:
            return {}

    # ---------- API ----------
    def client(self) -> dict:
        data = self._call("GET", "/v1/client")
        return _client_of(data) or _unwrap(data) or {}

    def sign_in(self, identifier: str, password: str):
        data = self._call("POST", "/v1/client/sign_ins", {"identifier": identifier, "password": password})
        return self._advance(data)

    def _advance(self, data):
        client = _client_of(data)
        sia = _sign_in_of(data)
        status = sia.get("status") or ""
        attempt_id = sia.get("id") or ""
        if status in ("complete", ""):
            session_id = (
                sia.get("created_session_id")
                or client.get("last_active_session_id")
                or client.get("first_session_id")
            )
            if not session_id:
                for se in client.get("sessions") or []:
                    if isinstance(se, dict) and se.get("id"):
                        session_id = se["id"]
                        break
            if not session_id:
                raise ClerkError("Sign-in accepted but no session id was returned.")
            return self.activate(session_id)
        if status in ("needs_second_factor", "needs_client_trust"):
            self._prepare(attempt_id, "email_code")
            hint = (
                "We sent a code to your email."
                if status == "needs_second_factor"
                else "New device — we sent a verification code to your email."
            )
            raise NeedCode(attempt_id, "email_code", status, hint)
        if status == "needs_first_factor":
            factors = sia.get("supported_first_factors") or []
            strategies = {f.get("strategy") for f in factors if isinstance(f, dict)}
            if "password" not in strategies:
                raise ClerkError("This account does not support password sign-in.")
            data = self._call(
                "POST", f"/v1/client/sign_ins/{attempt_id}/attempt_first_factor",
                {"strategy": "password"},
            )
            return self._advance(data)
        raise ClerkError(f"Unexpected sign-in status: {status or 'empty'}")

    def _prepare(self, attempt_id: str, strategy: str):
        try:
            self._call(
                "POST", f"/v1/client/sign_ins/{attempt_id}/prepare_second_factor",
                {"strategy": strategy},
            )
        except ClerkError as exc:
            self.log(f"warning: could not send the code automatically ({exc})")

    def submit_code(self, attempt_id: str, code: str, strategy: str = "email_code"):
        data = self._call(
            "POST", f"/v1/client/sign_ins/{attempt_id}/attempt_second_factor",
            {"strategy": strategy, "code": code},
        )
        return self._advance(data)

    def activate(self, session_id: str):
        try:
            self._call("POST", f"/v1/client/sessions/{session_id}/touch")
        except ClerkError:
            pass
        try:
            self._call("GET", "/v1/client")
        except ClerkError:
            pass
        if not self.cookie_value("__session", self.app_origin):
            self._mint(session_id)
        self.handshake()
        return {"session_id": session_id}

    def _mint(self, session_id: str):
        try:
            resp = _unwrap(self._call("POST", f"/v1/client/sessions/{session_id}/tokens"))
        except ClerkError:
            return
        jwt = resp.get("jwt") if isinstance(resp, dict) else None
        if not jwt and isinstance(resp, dict) and isinstance(resp.get("token"), dict):
            jwt = resp["token"].get("jwt")
        if jwt:
            self.set_cookie("__session", jwt, self.app_origin)
            self.save()

    def handshake(self) -> bool:
        redirect = self.app_origin + "/"
        url = (
            f"{self.clerk_origin}/v1/client/handshake"
            f"?redirect_url={urllib.parse.quote(redirect, safe='')}"
            f"&__clerk_api_version={urllib.parse.quote(self.api_version)}"
            f"&suffixed_cookies=false"
        )
        reached = False
        for _ in range(5):
            req = urllib.request.Request(url, headers={
                "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
                "accept-language": "en-US,en;q=0.9",
                "accept-encoding": "identity",
                "user-agent": _UA,
                "sec-ch-ua": '"Not-A.Brand";v="24", "Chromium";v="146"',
                "sec-ch-ua-mobile": "?0",
                "sec-ch-ua-platform": '"Windows"',
            })
            try:
                with self.opener.open(req, timeout=45) as resp:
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
        uat = self.cookie_value("__client_uat", self.app_origin)
        has_session = self.cookie_value("__session", self.app_origin) is not None
        if reached:
            self.save()
        return bool(reached and (has_session or uat not in (None, "0", 0)))

    def is_session_valid(self) -> bool:
        if not self.cookie_value("__session", self.app_origin):
            return False
        try:
            c = self.client()
        except ClerkError:
            return False
        if not isinstance(c, dict) or not c:
            return False
        if c.get("last_active_session_id") or c.get("first_session_id"):
            return True
        return any(isinstance(x, dict) and x.get("status") == "active" for x in (c.get("sessions") or []))


if __name__ == "__main__":
    import argparse

    ap = argparse.ArgumentParser(description="Clerk client probe / sign-in helper")
    ap.add_argument("--app", default="https://chat.together.ai")
    ap.add_argument("--clerk", default="https://clerk.chat.together.ai")
    ap.add_argument("--jar", default="clerk_cookies.txt")
    ap.add_argument("--email")
    ap.add_argument("--password-env", default="CLERK_PASSWORD")
    args = ap.parse_args()

    c = ClerkAuth(args.app, args.clerk, jar_path=args.jar)
    try:
        info = c.client()
        print("client keys:", sorted(info.keys()))
        if args.email:
            pwd = os.environ.get(args.password_env, "")
            if not pwd:
                raise SystemExit(f"set {args.password_env}")
            try:
                print("sign-in:", c.sign_in(args.email, pwd))
            except NeedCode as need:
                print("need code:", need.hint)
                code = input("code: ").strip()
                print("sign-in:", c.submit_code(need.attempt_id, code, need.strategy))
        else:
            print("handshake:", c.handshake(), "session valid:", c.is_session_valid())
        print("cookies:", [(x.name, x.domain) for x in c.jar])
    except ClerkError as exc:
        raise SystemExit(f"Clerk error: {exc}")
