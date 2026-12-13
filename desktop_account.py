"""Desktop OAuth account boundary. Secrets live only in the macOS Keychain.

The small state file contains mode/epoch only. It coordinates independent MCP
processes; it is deliberately separate from the learner's SQLite database.
"""
from __future__ import annotations

import asyncio
import base64
from concurrent.futures import TimeoutError as FutureTimeout
from contextlib import contextmanager, asynccontextmanager
import contextvars
import copy
from datetime import timedelta
import fcntl
import hashlib
import json
import logging
import os
from pathlib import Path
import secrets
import tempfile
import threading
import time
import uuid
from urllib.parse import parse_qs, urlsplit

import httpx
from mcp import ClientSession
from mcp.client.auth.oauth2 import OAuthClientProvider
from mcp.client.streamable_http import streamable_http_client
from mcp.shared.auth import OAuthClientInformationFull, OAuthClientMetadata, OAuthMetadata, OAuthToken

ISSUER = "https://language-memory.ca.auth0.com/"
API_ORIGIN = "https://language-memory-api.up.railway.app"
RESOURCE = API_ORIGIN + "/mcp"
SCOPES = "memory:read memory:write offline_access"
AUTHORIZE = ISSUER + "authorize"
TOKEN = ISSUER + "oauth/token"
REGISTER = ISSUER + "oidc/register"
REVOKE = ISSUER + "oauth/revoke"
PRM = API_ORIGIN + "/.well-known/oauth-protected-resource/mcp"
DISCOVERY = ISSUER + ".well-known/openid-configuration"
_account_context = contextvars.ContextVar("sayrove_account_context", default=False)


class AccountError(ValueError):
    """Only a stable, non-sensitive error code may cross the desktop boundary."""
    def __init__(self, code="cloud_unavailable", *, credential_os_status=None):
        self.code = code
        self.credential_os_status = credential_os_status
        super().__init__(code)


def _credential_failure(error):
    """Extract only numeric Security.framework status, never exception text."""
    status = None
    seen = set()
    while error is not None and id(error) not in seen and len(seen) < 8:
        seen.add(id(error))
        status = next((arg for arg in getattr(error, "args", ())
                       if type(arg) is int and -(2 ** 31) <= arg < 0), status)
        if status is not None:
            break
        error = error.__cause__ or error.__context__
    code = ({-128: "credential_store_denied", -25293: "credential_store_denied",
             -25308: "credential_store_interaction_required", -67030: "credential_store_app_identity"}
            .get(status, "credential_store_unavailable"))
    return AccountError(code, credential_os_status=status)


class _QuietOAuth(logging.Filter):
    def filter(self, record):
        # SDK exceptions can include token endpoint bodies or OAuth state.
        return not _account_context.get()


for _sdk_logger in ("mcp.client.auth.oauth2", "mcp.client.streamable_http", "mcp.client.session", "httpx",
                    "httpcore.connection", "httpcore.http11", "httpcore.http2", "httpcore.proxy", "httpcore.socks"):
    logging.getLogger(_sdk_logger).addFilter(_QuietOAuth())


class _StateFile:
    def __init__(self, path, *, cloud_only=True):
        self.path = Path(path)
        self.cloud_only = cloud_only

    @contextmanager
    def locked(self):
        self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        lock = self.path.with_suffix(self.path.suffix + ".lock")
        descriptor = os.open(lock, os.O_CREAT | os.O_RDWR, 0o600)
        try:
            os.fchmod(descriptor, 0o600)
            fcntl.flock(descriptor, fcntl.LOCK_EX)
            if self.path.exists():
                try:
                    state = json.loads(self.path.read_text())
                    if (not isinstance(state, dict) or state.get("mode") not in ("local", "cloud")
                            or state.get("state") not in ("signed_out", "connecting", "connected", "error")
                            or type(state.get("epoch")) is not int or state["epoch"] < 0):
                        raise ValueError()
                    slot = state.get("credential_slot")
                    if slot is not None and (not isinstance(slot, str) or len(slot) != 32
                                             or any(char not in "0123456789abcdef" for char in slot)):
                        raise ValueError()
                except (ValueError, OSError):
                    raise AccountError("account_state_unavailable") from None
            else:
                state = {"mode": "cloud" if self.cloud_only else "local",
                         "state": "signed_out" if self.cloud_only else "connected", "epoch": 0}
            before = dict(state)
            if self.cloud_only and state["mode"] == "local":
                state.update(mode="cloud", state="signed_out", epoch=state["epoch"] + 1)
                state.pop("error", None)
                state.pop("login_deadline", None)
            yield state
            if state != before or not self.path.exists():
                fd, temporary = tempfile.mkstemp(prefix=".account-", dir=self.path.parent)
                try:
                    with os.fdopen(fd, "w") as output:
                        json.dump(state, output, sort_keys=True)
                        output.flush()
                        os.fsync(output.fileno())
                    os.replace(temporary, self.path)
                finally:
                    if os.path.exists(temporary):
                        os.unlink(temporary)
        finally:
            os.close(descriptor)

    def read(self):
        with self.locked() as state:
            return dict(state)

    @asynccontextmanager
    async def operation(self, timeout):
        descriptor = os.open(self.path.with_suffix(".operation.lock"), os.O_CREAT | os.O_RDWR, 0o600)
        deadline = time.monotonic() + timeout
        try:
            os.fchmod(descriptor, 0o600)
            while True:
                try:
                    fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        raise AccountError("account_busy") from None
                    await asyncio.sleep(0.05)
            yield
        finally:
            os.close(descriptor)


class KeychainCredentials:
    """JSON credential envelope in a single OS Keychain item, never a file.

    An explicit backend is for isolated tests. Production accepts only the native
    macOS backend, and never keyrings.alt/plaintext or an automatic fallback.
    """
    def __init__(self, backend=None, *, service="Sayrove Desktop OAuth", account="language-memory-cloud"):
        self._backend = backend
        self.service, self.account = service, account

    def for_slot(self, slot):
        return KeychainCredentials(self._backend, service=self.service, account=self.account + ":connection:" + slot)

    def _keyring(self):
        if self._backend is None:
            try:
                from keyring.backends.macOS import Keyring
                self._backend = Keyring()
                if self._backend.priority <= 0:
                    raise ValueError()
            except Exception as error:
                raise _credential_failure(error) from None
        return self._backend

    def read(self):
        try:
            value = self._keyring().get_password(self.service, self.account)
            result = json.loads(value) if value else {}
            if not isinstance(result, dict):
                raise ValueError()
            return result
        except Exception as error:
            raise _credential_failure(error) from None

    def write(self, value):
        try:
            self._keyring().set_password(self.service, self.account, json.dumps(value, separators=(",", ":")))
        except Exception as error:
            raise _credential_failure(error) from None

    def clear(self):
        try:
            backend = self._keyring()
            if backend.get_password(self.service, self.account) is not None:
                backend.delete_password(self.service, self.account)
        except Exception as error:
            raise _credential_failure(error) from None


def _token_identity(tokens):
    # This is an account-consistency check, never a substitute for the resource
    # server's signature/audience/scope validation.
    try:
        payload = tokens.access_token.split(".")[1]
        claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
        audience = claims.get("aud")
        if (claims.get("iss") != ISSUER or not isinstance(claims.get("sub"), str) or not claims["sub"]
                or RESOURCE not in ([audience] if isinstance(audience, str) else audience or [])
                or not isinstance(claims.get("exp"), (int, float))):
            raise ValueError()
        return hashlib.sha256((ISSUER + "\0" + claims["sub"]).encode()).hexdigest(), claims["exp"]
    except Exception:
        raise AccountError("authentication_required") from None


class KeychainTokenStorage:
    """SDK TokenStorage implementation bound to one cross-process account epoch."""
    def __init__(self, credentials, state, epoch, *, request_scoped=False):
        self.credentials, self.state, self.epoch = credentials, state, epoch
        self.expires_at = 0.0
        # Only AccountManager's noninteractive provider opts in, while holding
        # the profile's operation lock. A new provider/storage is built for
        # every remote request, so another process's refresh is observed next
        # time. The SDK otherwise rereads the same Keychain item three times.
        self._request_scoped = request_scoped
        self._request_envelope = None

    @contextmanager
    def _envelope(self):
        with self.state.locked() as state:
            if state["epoch"] != self.epoch or state["mode"] != "cloud":
                raise AccountError("account_changed")
            if self._request_scoped and self._request_envelope is not None:
                value = copy.deepcopy(self._request_envelope)
            else:
                value = self.credentials.read()
                if value.get("epoch") != self.epoch:
                    value = {"epoch": self.epoch}
                if self._request_scoped:
                    self._request_envelope = copy.deepcopy(value)
            yield value

    def _persist(self, value):
        self.credentials.write(value)
        if self._request_scoped:
            # Publish only after the native store accepted the update. A
            # failed refresh/write must not expose unpersisted credentials.
            self._request_envelope = copy.deepcopy(value)

    async def get_tokens(self):
        with self._envelope() as value:
            self.expires_at = value.get("expires_at", 0.0)
            raw = value.get("tokens")
            return OAuthToken.model_validate(raw) if raw else None

    async def set_tokens(self, tokens):
        with self._envelope() as value:
            identity, jwt_expiry = _token_identity(tokens)
            if value.get("identity") and value["identity"] != identity:
                raise AccountError("account_changed")
            if tokens.scope and not {"memory:read", "memory:write"}.issubset(tokens.scope.split()):
                raise AccountError("authentication_required")
            # Some providers omit the refresh token when reusing an existing one.
            if not tokens.refresh_token and value.get("tokens", {}).get("refresh_token"):
                tokens = tokens.model_copy(update={"refresh_token": value["tokens"]["refresh_token"]})
            self.expires_at = min(jwt_expiry, time.time() + tokens.expires_in) if tokens.expires_in is not None else jwt_expiry
            value.update(tokens=tokens.model_dump(mode="json"), identity=identity, expires_at=self.expires_at)
            self._persist(value)

    async def get_client_info(self):
        with self._envelope() as value:
            raw = value.get("client")
            if not raw:
                return None
            result = OAuthClientInformationFull.model_validate(raw)
            if result.issuer != ISSUER or result.token_endpoint_auth_method != "none":
                raise AccountError("authentication_required")
            return result

    async def set_client_info(self, client_info):
        if client_info.issuer != ISSUER or client_info.token_endpoint_auth_method != "none":
            raise AccountError("authentication_required")
        with self._envelope() as value:
            value["client"] = client_info.model_dump(mode="json")
            self._persist(value)


class _Provider(OAuthClientProvider):
    def __init__(self, *, interactive, epoch_check=lambda: None, **kwargs):
        super().__init__(**kwargs)
        self.interactive = interactive
        self.epoch_check = epoch_check

    def _expected_issuer(self):
        return ISSUER

    def _select_authorization_server(self, advertised):
        if advertised != [ISSUER]:
            raise AccountError("oauth_configuration_invalid")
        return ISSUER

    async def _validate_resource_match(self, prm):
        if str(prm.resource) != RESOURCE or [str(x) for x in prm.authorization_servers] != [ISSUER]:
            raise AccountError("oauth_configuration_invalid")

    def validate_metadata(self):
        metadata = self.context.oauth_metadata
        if (metadata is None or str(metadata.issuer) != ISSUER
                or str(metadata.authorization_endpoint) != AUTHORIZE or str(metadata.token_endpoint) != TOKEN
                or str(metadata.registration_endpoint) != REGISTER
                or "S256" not in (metadata.code_challenge_methods_supported or [])):
            raise AccountError("oauth_configuration_invalid")

    async def _initialize(self):
        await super()._initialize()
        self.context.token_expiry_time = self.context.storage.expires_at - 30

    async def _perform_authorization(self):
        if not self.interactive:
            raise AccountError("authentication_required")
        self.validate_metadata()
        self.context.client_metadata.scope = SCOPES
        return await super()._perform_authorization()

    async def _refresh_token(self):
        self.validate_metadata()
        return await super()._refresh_token()

    async def _handle_refresh_response(self, response):
        if response.status_code != 200:
            raise AccountError("authentication_required")
        # Avoid the SDK's exception logger (which can contain token bodies).
        try:
            token = OAuthToken.model_validate_json(await response.aread())
            await self.context.storage.set_tokens(token)
            self.context.current_tokens = await self.context.storage.get_tokens()
            self.context.token_expiry_time = self.context.storage.expires_at - 30
            return True
        except AccountError:
            raise
        except Exception:
            raise AccountError("authentication_required") from None

    async def async_auth_flow(self, request):
        # Drive the SDK flow without its automatic OAuth redirects. Every network
        # destination is exact and token-bearing bodies can never follow a 307.
        flow = super()._auth_flow(request)
        try:
            outgoing = await flow.__anext__()
            while True:
                self.epoch_check()
                url = str(outgoing.url)
                metadata_urls = {PRM, API_ORIGIN + "/.well-known/oauth-protected-resource", DISCOVERY,
                                 ISSUER + ".well-known/oauth-authorization-server"}
                if outgoing is request:
                    if urlsplit(url).scheme != "https" or (url != RESOURCE and not url.startswith(API_ORIGIN + "/v1/")):
                        raise AccountError("unsupported_cloud_operation")
                elif url == REGISTER and outgoing.method == "POST":
                    if not self.interactive:
                        raise AccountError("authentication_required")
                    self.validate_metadata()
                    self.context.client_metadata.scope = SCOPES
                    registration = self.context.client_metadata.model_dump(mode="json", exclude_none=True)
                    # Auth0's previously verified native DCR flow needs this OIDC
                    # metadata field; SDK 1.30's model otherwise drops the extra.
                    registration["application_type"] = "native"
                    outgoing = httpx.Request("POST", REGISTER, json=registration)
                elif not ((outgoing.method == "GET" and url in metadata_urls)
                          or (outgoing.method == "POST" and url == TOKEN)):
                    raise AccountError("oauth_configuration_invalid")
                response = yield outgoing
                if 300 <= response.status_code < 400:
                    raise AccountError("oauth_configuration_invalid")
                outgoing = await flow.asend(response)
        except StopAsyncIteration:
            return
        finally:
            await flow.aclose()


class _Loopback:
    def __init__(self, timeout):
        self.timeout = timeout
        self.server = None
        self.future = None
        self.expected_state = None
        self.issuer_required = True

    async def start(self):
        self.future = asyncio.get_running_loop().create_future()
        self.server = await asyncio.start_server(self._handle, "127.0.0.1", 0, limit=8192)
        self.port = self.server.sockets[0].getsockname()[1]
        self.url = f"http://127.0.0.1:{self.port}/oauth/callback"
        return self.url

    async def _handle(self, reader, writer):
        status = 400
        try:
            raw = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 5)
            lines = raw.decode("ascii").split("\r\n")
            method, target, protocol = lines[0].split(" ")
            headers = {}
            for line in lines[1:]:
                if not line:
                    continue
                key, value = line.split(":", 1)
                key = key.lower()
                if key in headers:
                    raise ValueError()
                headers[key] = value.strip()
            url = urlsplit(target)
            query = parse_qs(url.query, keep_blank_values=True)
            if (method != "GET" or protocol not in ("HTTP/1.0", "HTTP/1.1") or url.scheme or url.netloc
                    or url.path != "/oauth/callback" or url.fragment
                    or headers.get("host") != f"127.0.0.1:{self.port}"
                    or headers.get("origin") or any(len(values) != 1 for values in query.values())
                    or ("code" in query and "error" in query)
                    or not self.expected_state or not secrets.compare_digest(query.get("state", [""])[0], self.expected_state)
                    or (self.issuer_required and query.get("iss") != [ISSUER])
                    or ("iss" in query and query["iss"] != [ISSUER])):
                raise ValueError()
            if self.future.done():
                raise ValueError()
            if "error" in query:
                self.future.set_exception(AccountError("login_cancelled"))
            elif query.get("code", [""])[0] and len(query["code"][0]) <= 4096:
                self.future.set_result((query["code"][0], query["state"][0]))
            else:
                raise ValueError()
            status = 200
        except Exception:
            pass
        body = b"You can close this window and return to Sayrove." if status == 200 else b"Invalid callback. Return to Sayrove."
        writer.write(f"HTTP/1.1 {status} {'OK' if status == 200 else 'Bad Request'}\r\nContent-Type: text/plain; charset=utf-8\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nContent-Security-Policy: default-src 'none'; frame-ancestors 'none'\r\nConnection: close\r\nContent-Length: {len(body)}\r\n\r\n".encode() + body)
        try:
            await writer.drain()
        except (ConnectionError, OSError):
            pass
        finally:
            writer.close()
            try:
                await writer.wait_closed()
            except (ConnectionError, OSError):
                pass

    async def wait(self):
        return await asyncio.wait_for(self.future, self.timeout)

    async def close(self):
        if self.server:
            self.server.close()
            await self.server.wait_closed()
        if self.future and not self.future.done():
            self.future.cancel()


def _account_error(error):
    if isinstance(error, AccountError):
        return error
    for child in getattr(error, "exceptions", []):
        result = _account_error(child)
        if result.code != "cloud_unavailable":
            return result
    return AccountError("cloud_unavailable")


def _import_payload(value):
    """Capture a bounded JSON object before handing it to the account worker."""
    tables = {"knowledge", "settings", "capture_preferences", "encounters", "review_events", "memory_states",
              "learner_preferences", "export_receipts", "study_sessions", "study_items", "study_answers"}
    if (not isinstance(value, dict) or set(value) != {"schema_version", "source_id", "tables"}
            or type(value.get("schema_version")) is not int or value["schema_version"] != 1
            or not isinstance(value.get("source_id"), str)
            or not isinstance(value.get("tables"), dict) or set(value["tables"]) != tables
            or any(not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows)
                   for rows in value["tables"].values())):
        raise AccountError("unsupported_cloud_operation")
    try:
        if str(uuid.UUID(value["source_id"])) != value["source_id"]:
            raise ValueError()
        encoded = json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
        if len(encoded.encode("utf-8")) > 8 * 1024 * 1024:
            raise ValueError()
        return json.loads(encoded)
    except (ValueError, TypeError, UnicodeError):
        raise AccountError("unsupported_cloud_operation") from None


class AccountManager:
    def __init__(self, *, state_path=None, credentials=None, http_transport=None, login_timeout=300, request_timeout=30,
                 cloud_only=True, capture_timeout=1.5):
        if type(cloud_only) is not bool:
            raise ValueError("cloud_only must be a boolean")
        self.cloud_only = cloud_only
        self.state = _StateFile(state_path or Path.home() / "Library/Application Support/Codex Language Memory/account-state.json",
                                cloud_only=cloud_only)
        # Separate profiles can have the same numeric epoch. Bind their Keychain
        # items to the canonical state path, so neither reads nor deletes another
        # profile's account while same-profile MCP processes still share refresh.
        namespace = hashlib.sha256(os.fsencode(self.state.path.resolve())).hexdigest()
        self._base_credentials = credentials or KeychainCredentials(account="language-memory-cloud:" + namespace)
        self._credential_slots = {}
        self.http_transport = http_transport
        self.login_timeout, self.request_timeout = login_timeout, request_timeout
        if type(capture_timeout) not in (int, float) or not 0 < capture_timeout <= request_timeout:
            raise ValueError("Invalid automatic capture timeout")
        self.capture_timeout = capture_timeout
        self._http_client = None
        self._metadata_cache = None
        self._last_capture_timing = None
        self._lock = threading.RLock()
        self._login_future = None
        self._authorization = None
        self._login_epoch = None
        self._loop = None
        self._thread = None
        self._closed = False
        self._revocations = set()
        self.state.read()

    def _credentials_for(self, state):
        slot = state.get("credential_slot")
        if slot is None:
            # Existing connected releases retain their original Keychain item.
            # Failed legacy items are never accessed by a new login.
            return self._base_credentials
        if slot not in self._credential_slots:
            self._credential_slots.setdefault(slot, self._base_credentials.for_slot(slot))
        return self._credential_slots[slot]

    @property
    def credentials(self):
        return self._credentials_for(self.state.read())

    def status(self):
        with self._lock:
            with self.state.locked() as stored:
                if stored["state"] == "connecting" and stored.get("login_deadline", 0) < time.time():
                    stored.update(state="error", error="login_timeout", epoch=stored["epoch"] + 1)
                    stored.pop("login_deadline", None)
                state = dict(stored)
            cloud = state["mode"] == "cloud"
            result = {key: state[key] for key in ("mode", "state", "epoch")}
            result["capabilities"] = {"export": not cloud or state["state"] == "connected", "speech": not cloud or state["state"] == "connected", "study": not cloud}
            if self._login_epoch == state["epoch"] and state["state"] == "connecting" and self._authorization:
                result["authorization_url"] = self._authorization
            if state.get("error"):
                result["error"] = state["error"]
                if type(state.get("credential_os_status")) is int:
                    result["credential_os_status"] = state["credential_os_status"]
            return result

    def _submit(self, coroutine):
        with self._lock:
            if self._closed:
                coroutine.close()
                raise AccountError("cloud_unavailable")
            if self._loop is None:
                ready = threading.Event()
                def run():
                    loop = asyncio.new_event_loop()
                    asyncio.set_event_loop(loop)
                    self._loop = loop
                    ready.set()
                    try:
                        loop.run_forever()
                    finally:
                        loop.close()
                self._thread = threading.Thread(target=run, name="sayrove-account", daemon=True)
                self._thread.start()
                ready.wait()
            return asyncio.run_coroutine_threadsafe(coroutine, self._loop)

    def _assert_epoch(self, epoch):
        state = self.state.read()
        if state["epoch"] != epoch or state["mode"] != "cloud":
            raise AccountError("account_changed")

    def _change(self, mode, state):
        if self.cloud_only and mode != "cloud":
            raise AccountError("unsupported_cloud_operation")
        with self._lock:
            revoke = None
            with self.state.locked() as stored:
                old_credentials, can_clear, cleanup_error = self._credentials_for(stored), False, None
                # A failed/signed-out item may have an inaccessible ACL from an
                # older executable. Never read or delete it before reconnecting.
                credential_blocked = stored.get("error") in {
                    "credential_store_unavailable", "credential_store_denied",
                    "credential_store_interaction_required", "credential_store_app_identity",
                }
                if stored["mode"] == "cloud" and stored["state"] == "connected" and not credential_blocked:
                    try:
                        old = old_credentials.read()
                        can_clear = True
                        client, tokens = old.get("client", {}), old.get("tokens", {})
                        if (old.get("epoch") == stored["epoch"] and client.get("issuer") == ISSUER
                                and client.get("token_endpoint_auth_method") == "none"
                                and isinstance(client.get("client_id"), str) and client["client_id"]
                                and isinstance(tokens.get("refresh_token"), str) and tokens["refresh_token"]):
                            revoke = (tokens["refresh_token"], client["client_id"])
                    except AccountError as error:
                        cleanup_error = error
                stored.update(mode=mode, state=state, epoch=stored["epoch"] + 1)
                stored.pop("error", None)
                stored.pop("credential_os_status", None)
                stored.pop("login_deadline", None)
                if state == "connecting":
                    stored["login_deadline"] = time.time() + self.login_timeout
                    stored["credential_slot"] = secrets.token_hex(16)
                self._authorization = None
                self._login_epoch = None
                if self._login_future:
                    self._login_future.cancel()
                    self._login_future = None
                # Commit local invalidation before any optional revocation IO.
                if can_clear:
                    try:
                        old_credentials.clear()
                    except AccountError as error:
                        cleanup_error = error
                if cleanup_error is not None and state != "connecting":
                    stored["error"] = cleanup_error.code
                    if cleanup_error.credential_os_status is not None:
                        stored["credential_os_status"] = cleanup_error.credential_os_status
                epoch = stored["epoch"]
            if revoke:
                coroutine = self._revoke(*revoke)
                try:
                    future = self._submit(coroutine)
                except (AccountError, RuntimeError):
                    coroutine.close()
                else:
                    self._revocations.add(future)
                    future.add_done_callback(self._revocations.discard)
            return epoch

    async def _revoke(self, refresh_token, client_id):
        """Best effort only; never restore local authorization after failure."""
        context = _account_context.set(True)
        try:
            async with asyncio.timeout(5):
                async with httpx.AsyncClient(transport=self.http_transport, timeout=5, follow_redirects=False,
                                             trust_env=False) as client:
                    discovery = await client.get(DISCOVERY)
                    if discovery.status_code != 200:
                        return
                    metadata = discovery.json()
                    if metadata.get("issuer") != ISSUER or metadata.get("revocation_endpoint") != REVOKE:
                        return
                    # No access token, client secret, account id or SSO logout.
                    await client.post(REVOKE, data={"token": refresh_token, "client_id": client_id,
                                                   "token_type_hint": "refresh_token"})
        except Exception:
            pass
        finally:
            _account_context.reset(context)

    def disconnect(self):
        self._change("cloud", "signed_out")
        return self.status()

    def use_local(self):
        # Kept solely for explicit legacy fixtures; production never exposes a
        # local storage mode and cannot silently fall back after sign-out.
        if self.cloud_only:
            raise AccountError("unsupported_cloud_operation")
        self._change("local", "connected")
        return self.status()

    def account_fingerprint(self, *, expected_epoch=None):
        """Internal receipt binding, never included in public account status."""
        with self.state.locked() as state:
            if expected_epoch is not None and state["epoch"] != expected_epoch:
                raise AccountError("account_changed")
            if state["mode"] != "cloud" or state["state"] != "connected":
                raise AccountError("authentication_required")
            value = self._credentials_for(state).read()
            if value.get("epoch") != state["epoch"]:
                raise AccountError("authentication_required")
            try:
                fingerprint, _ = _token_identity(OAuthToken.model_validate(value.get("tokens")))
                client = value.get("client", {})
                if (value.get("identity") != fingerprint or client.get("issuer") != ISSUER
                        or client.get("token_endpoint_auth_method") != "none"):
                    raise ValueError()
            except Exception:
                raise AccountError("authentication_required") from None
            return fingerprint

    def begin_login(self):
        with self._lock:
            current = self.state.read()
            if (self._login_future and not self._login_future.done() and current["epoch"] == self._login_epoch):
                return self.status()
            epoch = self._change("cloud", "connecting")
            self._login_epoch = epoch
            self._login_future = self._submit(self._login(epoch))
        return self.status()

    async def _provider(self, epoch, *, callback=None):
        storage = KeychainTokenStorage(self.credentials, self.state, epoch, request_scoped=callback is None)
        old_client = await storage.get_client_info() if callback is None else None
        redirect = await callback.start() if callback else str(old_client.redirect_uris[0]) if old_client and old_client.redirect_uris else "http://127.0.0.1:1/oauth/callback"
        metadata = OAuthClientMetadata(redirect_uris=[redirect], token_endpoint_auth_method="none",
                                      grant_types=["authorization_code", "refresh_token"], response_types=["code"],
                                      scope=SCOPES, client_name="Sayrove Desktop")
        async def redirect_handler(url):
            self._assert_epoch(epoch)
            parsed = urlsplit(url)
            values = parse_qs(parsed.query)
            if (parsed.scheme + "://" + parsed.netloc + parsed.path != AUTHORIZE
                    or values.get("resource") != [RESOURCE] or values.get("scope") != [SCOPES]
                    or values.get("code_challenge_method") != ["S256"] or not values.get("state")
                    or values.get("redirect_uri") != [redirect]):
                raise AccountError("oauth_configuration_invalid")
            callback.expected_state = values["state"][0]
            with self._lock:
                self._assert_epoch(epoch)
                self._authorization = url
        provider = _Provider(server_url=RESOURCE, client_metadata=metadata, storage=storage,
                             redirect_handler=redirect_handler if callback else None,
                             callback_handler=callback.wait if callback else None,
                             timeout=self.login_timeout, interactive=callback is not None,
                             epoch_check=lambda: self._assert_epoch(epoch))
        cached = self._metadata_cache
        if callback is not None or not cached or cached[0] != epoch or time.monotonic() >= cached[1]:
            client = self._shared_client()
            prm_response, meta_response = await asyncio.gather(client.get(PRM), client.get(DISCOVERY))
            if prm_response.status_code != 200 or meta_response.status_code != 200:
                raise AccountError("oauth_configuration_invalid")
            from mcp.shared.auth import ProtectedResourceMetadata
            prm = ProtectedResourceMetadata.model_validate_json(prm_response.content)
            await provider._validate_resource_match(prm)
            metadata = OAuthMetadata.model_validate_json(meta_response.content)
            provider.context.oauth_metadata = metadata
            provider.validate_metadata()
            cached = (epoch, time.monotonic() + 300, prm, metadata,
                      meta_response.json().get("authorization_response_iss_parameter_supported", False))
            self._metadata_cache = cached
        if cached:
            await provider._validate_resource_match(cached[2])
            provider.context.protected_resource_metadata = cached[2].model_copy(deep=True)
            provider.context.auth_server_url = ISSUER
            provider.context.oauth_metadata = cached[3].model_copy(deep=True)
            provider.validate_metadata()
            callback and setattr(callback, "issuer_required", cached[4])
        return provider

    def _client(self, provider=None):
        return httpx.AsyncClient(auth=provider, transport=self.http_transport, follow_redirects=False,
                                 timeout=httpx.Timeout(self.request_timeout), trust_env=False)

    def _shared_client(self):
        # Owned by the account worker loop. Auth remains per request, never a
        # shared default that could survive an account/epoch transition.
        if self._http_client is None:
            self._http_client = self._client()
        return self._http_client

    async def _rest(self, provider, method, path, *, params=None, body=None):
        self._assert_epoch(provider.context.storage.epoch)
        values = {key: str(value).lower() if isinstance(value, bool) else value
                  for key, value in (params or {}).items() if value is not None}
        response = await self._shared_client().request(method, API_ORIGIN + path, auth=provider,
            params=values, **({"json": body} if body is not None else {}))
        if response.status_code in (401, 403):
            self._metadata_cache = None
            raise AccountError("authentication_required")
        if response.status_code >= 500:
            raise AccountError("cloud_unavailable")
        if path == "/v1/observations/context" and response.status_code in (404, 405):
            # An old backend has no such route and has not committed a capture.
            # Only this definitive response permits a legacy fallback.
            return {"status": "failed", "error": "single_call_unavailable"}
        if response.status_code not in (200, 201, 400, 404, 409, 422):
            raise AccountError("cloud_request_failed")
        result = response.json()
        if not isinstance(result, dict):
            raise AccountError("invalid_cloud_response")
        if response.status_code >= 400 and "status" not in result:
            return {"status": "failed", "error": "invalid_request" if response.status_code in (400, 422) else "not_found"}
        return result

    async def _mcp(self, provider, name=None, arguments=None):
        async with self._client(provider) as client:
            async with streamable_http_client(RESOURCE, http_client=client) as (read, write, _):
                timeout = self.login_timeout if provider.interactive else self.request_timeout
                async with ClientSession(read, write, read_timeout_seconds=timedelta(seconds=timeout)) as session:
                    await session.initialize()
                    if name is None:
                        return {}
                    result = await session.call_tool(name, arguments or {})
                    if result.isError:
                        raise AccountError("cloud_tool_failed")
                    if not isinstance(result.structuredContent, dict):
                        raise AccountError("invalid_cloud_response")
                    return result.structuredContent

    async def _audio(self, epoch, access_token, path):
        """Proxy bounded authenticated audio bytes, never provider URLs or keys."""
        self._assert_epoch(epoch)
        # Authentication/refresh completed under the operation lock. Synthesis
        # uses this fixed bearer once, so its long stream cannot serialize chat
        # captures or trigger an OAuth refresh outside that lock.
        async with self._shared_client().stream("GET", API_ORIGIN + path, auth=None,
                headers={"Accept": "audio/wav, audio/mpeg", "Authorization": "Bearer " + access_token}) as response:
            if response.status_code in (401, 403):
                self._metadata_cache = None
                raise AccountError("authentication_required")
            if response.status_code != 200:
                if response.status_code == 404:
                    return {"status": "not_found", "error": "not_found"}
                if response.status_code == 429:
                    return {"status": "failed", "error": "speech_busy"}
                if response.status_code == 422:
                    try:
                        maximum_error = 4096
                        declared_error = int(response.headers.get("content-length", "0"))
                        if not 0 <= declared_error <= maximum_error:
                            raise ValueError()
                        chunks, size = [], 0
                        async for chunk in response.aiter_bytes(chunk_size=maximum_error + 1):
                            size += len(chunk)
                            if size > maximum_error:
                                raise ValueError()
                            chunks.append(chunk)
                        code = json.loads(b"".join(chunks)).get("error")
                    except (ValueError, UnicodeError, AttributeError):
                        code = None
                    return {"status": "failed", "error": code if code in ("speech_language_unavailable",
                        "speech_sandbox_limited", "speech_not_found", "speech_pronunciation_ambiguous") else "speech_unavailable"}
                return {"status": "failed", "error": "speech_unavailable"}
            mime = response.headers.get("content-type", "").split(";", 1)[0].strip().lower()
            if mime not in ("audio/wav", "audio/mpeg"):
                raise AccountError("invalid_cloud_response")
            maximum = 2 * 1024 * 1024
            try:
                declared = int(response.headers.get("content-length", "0"))
            except ValueError:
                raise AccountError("invalid_cloud_response") from None
            if not 0 <= declared <= maximum:
                raise AccountError("invalid_cloud_response")
            chunks, size = [], 0
            async for chunk in response.aiter_bytes():
                size += len(chunk)
                if size > maximum:
                    raise AccountError("invalid_cloud_response")
                chunks.append(chunk)
            if not size or (declared and size != declared):
                raise AccountError("invalid_cloud_response")
            return {"status": "ok", "audio": b"".join(chunks), "mime_type": mime}

    async def _remote_audio(self, epoch, path, *, budget=None):
        """Serialize credential refresh, then release captures during synthesis."""
        token = _account_context.set(True)
        budget = self.request_timeout if budget is None else budget
        try:
            async with asyncio.timeout(budget):
                async with self.state.operation(budget):
                    self._assert_epoch(epoch)
                    provider = await self._provider(epoch)
                    settings = await self._rest(provider, "GET", "/v1/settings")
                    if "enabled" not in settings:
                        raise AccountError("invalid_cloud_response")
                    current = provider.context.current_tokens
                    if current is None or not current.access_token:
                        raise AccountError("authentication_required")
                    access_token = current.access_token
                    self._assert_epoch(epoch)
                result = await self._audio(epoch, access_token, path)
                self._assert_epoch(epoch)
                with self.state.locked() as state:
                    if state["epoch"] != epoch or state["mode"] != "cloud":
                        raise AccountError("account_changed")
                    state.update(state="connected")
                    state.pop("error", None)
                    state.pop("credential_os_status", None)
                return result
        except Exception as error:
            safe = _account_error(error)
            self._failure(epoch, safe.code, safe.credential_os_status)
            raise safe from None
        finally:
            _account_context.reset(token)

    async def _activity_token(self, epoch, *, refresh, budget):
        # UI counters must not serialize a capture behind their network request.
        # Use one short, serialized credential snapshot and a fixed bearer; only
        # an explicit activity read may refresh an expired token.
        async with self.state.operation(min(budget, 2 if refresh else .15)):
            self._assert_epoch(epoch)
            storage = KeychainTokenStorage(self.credentials, self.state, epoch, request_scoped=True)
            client = await storage.get_client_info()
            current = await storage.get_tokens()
            if client is not None and current is not None:
                identity, expiry = _token_identity(current)
                with storage._envelope() as envelope:
                    if envelope.get("identity") != identity:
                        raise AccountError("authentication_required")
                if min(storage.expires_at, expiry) > time.time() + 30:
                    self._assert_epoch(epoch)
                    return current.access_token
            if not refresh:
                raise AccountError("account_busy")
            provider = await self._provider(epoch)
            await self._rest(provider, "GET", "/v1/settings")
            current = provider.context.current_tokens
            if current is None or not current.access_token:
                raise AccountError("authentication_required")
            self._assert_epoch(epoch)
            return current.access_token

    async def _remote_activity(self, epoch, path, *, method, params=None, body=None, budget=None):
        token = _account_context.set(True)
        budget = self.request_timeout if budget is None else budget
        try:
            async with asyncio.timeout(budget):
                access = await self._activity_token(epoch, refresh=method == "GET", budget=budget)
                self._assert_epoch(epoch)
                async with self._shared_client().stream(method, API_ORIGIN + path, auth=None,
                        params=params, headers={"Authorization": "Bearer " + access, "Accept": "application/json"},
                        **({"json": body} if body is not None else {})) as response:
                    if response.status_code in (401, 403):
                        raise AccountError("authentication_required")
                    if response.status_code >= 500:
                        raise AccountError("cloud_unavailable")
                    if response.status_code != 200:
                        raise AccountError("cloud_request_failed")
                    if response.headers.get("content-type", "").split(";", 1)[0].strip().lower() != "application/json":
                        raise AccountError("invalid_cloud_response")
                    chunks, size = [], 0
                    async for chunk in response.aiter_bytes(chunk_size=8192):
                        size += len(chunk)
                        if size > 131072:
                            raise AccountError("invalid_cloud_response")
                        chunks.append(chunk)
                    result = json.loads(b"".join(chunks))
                    if not isinstance(result, dict):
                        raise AccountError("invalid_cloud_response")
                self._assert_epoch(epoch)
                return result
        except Exception as error:
            safe = _account_error(error)
            # Optional UI counters must not turn a timeout/busy state into an
            # account error. Real authentication/account failures still apply.
            if safe.code in {"authentication_required", "account_changed", "credential_store_unavailable",
                             "credential_store_denied", "credential_store_interaction_required", "credential_store_app_identity"}:
                self._failure(epoch, safe.code, safe.credential_os_status)
            raise safe from None
        finally:
            _account_context.reset(token)

    async def _remote_export_page(self, epoch, path, *, params, budget, max_bytes):
        from exports import ExportError
        token = _account_context.set(True)
        try:
            async with asyncio.timeout(budget):
                access = await self._activity_token(epoch, refresh=True, budget=budget)
                identity, _ = _token_identity(OAuthToken(access_token=access, token_type="Bearer"))
                self._assert_epoch(epoch)
                values = {key: str(value).lower() if type(value) is bool else value
                          for key, value in (params or {}).items() if value is not None}
                async with self._shared_client().stream("GET", API_ORIGIN + path, auth=None, params=values,
                        headers={"Authorization": "Bearer " + access, "Accept": "application/json",
                                 "Accept-Encoding": "identity"}) as response:
                    if response.status_code in (401, 403):
                        raise AccountError("authentication_required")
                    if response.status_code >= 500:
                        raise AccountError("cloud_unavailable")
                    if response.status_code != 200:
                        raise AccountError("cloud_request_failed")
                    if response.headers.get("content-type", "").split(";", 1)[0].strip().lower() != "application/json":
                        raise AccountError("invalid_cloud_response")
                    try:
                        declared = int(response.headers.get("content-length", "0"))
                    except ValueError:
                        raise AccountError("invalid_cloud_response") from None
                    if declared < 0:
                        raise AccountError("invalid_cloud_response")
                    if declared > max_bytes:
                        raise ExportError("exportTooLarge")
                    chunks, size = [], 0
                    async for chunk in response.aiter_bytes(chunk_size=16384):
                        size += len(chunk)
                        if size > max_bytes:
                            raise ExportError("exportTooLarge")
                        chunks.append(chunk)
                    if not size or (declared and response.headers.get("content-encoding", "identity") == "identity" and size != declared):
                        raise AccountError("invalid_cloud_response")
                    result = json.loads(b"".join(chunks))
                    if not isinstance(result, dict):
                        raise AccountError("invalid_cloud_response")
                self._assert_epoch(epoch)
                return {"data": result, "identity": identity, "epoch": epoch, "source_bytes": size}
        except ExportError:
            raise
        except Exception as error:
            safe = _account_error(error)
            if safe.code in {"authentication_required", "account_changed", "credential_store_unavailable",
                             "credential_store_denied", "credential_store_interaction_required", "credential_store_app_identity"}:
                self._failure(epoch, safe.code, safe.credential_os_status)
            raise safe from None
        finally:
            _account_context.reset(token)

    def _failure(self, epoch, code, credential_os_status=None):
        with self.state.locked() as state:
            if state["epoch"] != epoch or state["mode"] != "cloud":
                return
            if code in ("authentication_required", "login_cancelled", "account_changed"):
                state["state"] = "signed_out"
            elif state["state"] != "connected":
                state["state"] = "error"
            state["error"] = code
            state.pop("credential_os_status", None)
            if credential_os_status is not None:
                state["credential_os_status"] = credential_os_status
            state.pop("login_deadline", None)
            if state["state"] == "signed_out":
                state["epoch"] += 1
                try:
                    self._credentials_for(state).clear()
                except AccountError:
                    pass

    async def _login(self, epoch):
        token = _account_context.set(True)
        callback = _Loopback(self.login_timeout)
        try:
            async with asyncio.timeout(self.login_timeout):
                async with self.state.operation(self.login_timeout):
                    self._assert_epoch(epoch)
                    provider = await self._provider(epoch, callback=callback)
                    await self._mcp(provider)
                    self._assert_epoch(epoch)
                    with self.state.locked() as state:
                        if state["epoch"] != epoch:
                            raise AccountError("account_changed")
                        state.update(state="connected")
                        state.pop("error", None)
                        state.pop("credential_os_status", None)
                        state.pop("login_deadline", None)
        except asyncio.CancelledError:
            raise
        except Exception as error:
            safe = _account_error(error)
            self._failure(epoch, "login_timeout" if isinstance(error, TimeoutError) else safe.code,
                          safe.credential_os_status)
        finally:
            await callback.close()
            _account_context.reset(token)

    async def _remote(self, epoch, *, name=None, arguments=None, path=None, params=None, method="GET", body=None,
                      budget=None, capture_context=False, audio=False, activity=False, export_page=False, max_bytes=None):
        if export_page:
            return await self._remote_export_page(epoch, path, params=params, budget=budget, max_bytes=max_bytes)
        if audio:
            return await self._remote_audio(epoch, path, budget=budget)
        if activity:
            return await self._remote_activity(epoch, path, method=method, params=params, body=body, budget=budget)
        token = _account_context.set(True)
        budget = self.request_timeout if budget is None else budget
        started = time.perf_counter()
        locked_at = metadata_at = finished_at = None
        successful = False
        automatic = name in ("save_points", "capture_points", "capture_and_context") and (arguments or {}).get("source", "automatic") == "automatic"
        def timing():
            end = finished_at or time.perf_counter()
            return {"total_ms": round((end - started) * 1000), "deadline_ms": round(budget * 1000),
                "lock_wait_ms": round(((locked_at or end) - started) * 1000),
                "metadata_ms": round(((metadata_at or end) - locked_at) * 1000) if locked_at else 0,
                "request_ms": round((end - metadata_at) * 1000) if metadata_at else 0}
        try:
            async with asyncio.timeout(budget):
                async with self.state.operation(budget):
                    locked_at = time.perf_counter()
                    self._assert_epoch(epoch)
                    provider = await self._provider(epoch)
                    metadata_at = time.perf_counter()
                    if capture_context:
                        settings = await self._rest(provider, "GET", "/v1/settings")
                        if "enabled" not in settings:
                            raise AccountError("invalid_cloud_response")
                        capabilities = settings.get("_capabilities", {})
                        result = {**settings, "_capture": {"scene_names": [], "scenes_truncated": False,
                            "lightweight_capture": isinstance(capabilities, dict) and capabilities.get("lightweight_capture") is True,
                            "fetched_at": time.time(), "reuse_for_seconds": 60,
                            "automatic_timeout_ms": round(self.capture_timeout * 1000),
                            "last_capture_timing": self._last_capture_timing,
                            "unsupported": ["learning_profile", "learning_preferences", "point_history", "study_sessions"]}}
                    elif path is None and name in ("get_settings", "list_scenes", "find_points", "save_points", "capture_points", "capture_and_context"):
                        routes = {"get_settings": "/v1/settings", "list_scenes": "/v1/scenes", "find_points": "/v1/points", "save_points": "/v1/captures", "capture_points": "/v1/observations", "capture_and_context": "/v1/observations/context"}
                        writing = name in ("save_points", "capture_points", "capture_and_context")
                        result = await self._rest(provider, "POST" if writing else "GET", routes[name],
                            body=arguments if writing else None, params=None if writing else arguments)
                    elif path is None:
                        result = await self._mcp(provider, name, arguments)
                    else:
                        async with self._client(provider) as client:
                            response = await client.request(method, API_ORIGIN + path, params=params,
                                                            **({"json": body} if body is not None else {}))
                            if response.status_code in (401, 403):
                                raise AccountError("authentication_required")
                            if response.status_code >= 500:
                                raise AccountError("cloud_unavailable")
                            from quiz_models import quiz_route
                            accepted = ((200, 201, 400, 404, 409, 413, 422) if path == "/v1/desktop-imports" else
                                        (200, 201, 400, 404, 409, 422) if quiz_route(method, path) else (200, 404))
                            if response.status_code not in accepted:
                                raise AccountError("cloud_request_failed")
                            result = response.json()
                            if not isinstance(result, dict):
                                raise AccountError("invalid_cloud_response")
                    self._assert_epoch(epoch)
                    with self.state.locked() as state:
                        if state["epoch"] != epoch or state["mode"] != "cloud":
                            raise AccountError("account_changed")
                        state.update(state="connected")
                        state.pop("error", None)
                        state.pop("credential_os_status", None)
                    finished_at = time.perf_counter()
                    successful = True
                    if capture_context or automatic:
                        result = {**result, "_timing": timing()}
                    return result
        except Exception as error:
            if isinstance(error, (TimeoutError, httpx.TimeoutException)) and budget < self.request_timeout:
                raise AccountError("capture_budget_exceeded") from None
            safe = _account_error(error)
            self._failure(epoch, safe.code, safe.credential_os_status)
            raise safe from None
        finally:
            if automatic:
                self._last_capture_timing = {**timing(), "response_received": successful}
            _account_context.reset(token)

    def _call(self, *, expected_epoch=None, **kwargs):
        state = self.state.read()
        if expected_epoch is not None and state["epoch"] != expected_epoch:
            raise AccountError("account_changed")
        if state["mode"] != "cloud" or state["state"] not in ("connected", "error"):
            raise AccountError("authentication_required")
        future = self._submit(self._remote(state["epoch"], **kwargs))
        try:
            result = future.result(timeout=kwargs.get("budget", self.request_timeout) + 0.15)
            self._assert_epoch(state["epoch"])
            return result
        except FutureTimeout:
            future.cancel()
            raise AccountError("capture_budget_exceeded" if "budget" in kwargs and not kwargs.get("activity") and not kwargs.get("export_page") else "cloud_unavailable") from None

    def capture_context(self, *, expected_epoch=None):
        return self._call(name="get_settings", capture_context=True, expected_epoch=expected_epoch, budget=self.capture_timeout)

    def call_tool(self, name, args=None, *, expected_epoch=None):
        # The deployed server is the authority for supported tool names. Names
        # remain bounded; an unsupported tool returns an explicit error, never SQLite.
        if not isinstance(name, str) or not name or len(name) > 100 or (args is not None and not isinstance(args, dict)):
            raise AccountError("unsupported_cloud_operation")
        budget = {"budget": self.capture_timeout} if name in ("save_points", "capture_points", "capture_and_context") and (args or {}).get("source", "automatic") == "automatic" else {}
        return self._call(name=name, arguments=args, expected_epoch=expected_epoch, **budget)

    def request_api(self, method, path, params=None, json=None, *, expected_epoch=None):
        if path == "/v1/feedback/contact":
            if method != "GET" or params is not None or json is not None:
                raise AccountError("unsupported_cloud_operation")
            if type(expected_epoch) is not int or expected_epoch < 0:
                raise AccountError("connection_epoch_required")
            return self._call(path=path, method=method, expected_epoch=expected_epoch)
        import re
        from quiz_models import QUIZ_UUID_PATTERN, QuizAbandonBody, QuizAnswerBody, QuizNextBody, QuizPreview, QuizStart, quiz_route
        point_image = re.fullmatch(r"/v1/points/([1-9][0-9]{0,15})/image", path) if isinstance(path, str) else None
        quiz_image = re.fullmatch(r"/v1/quiz/sessions/(" + QUIZ_UUID_PATTERN + r")/questions/(" + QUIZ_UUID_PATTERN + r")/image", path) if isinstance(path, str) else None
        if point_image is not None or quiz_image is not None:
            if (method != "GET" or params is not None or json is not None
                    or (point_image is not None and int(point_image[1]) > 9007199254740991)):
                raise AccountError("unsupported_cloud_operation")
            if type(expected_epoch) is not int or expected_epoch < 0:
                raise AccountError("connection_epoch_required")
            return self._call(path=path, method=method, expected_epoch=expected_epoch)
        quiz = quiz_route(method, path)
        if quiz is not None:
            if params is not None:
                raise AccountError("unsupported_cloud_operation")
            if type(expected_epoch) is not int or expected_epoch < 0:
                raise AccountError("connection_epoch_required")
            if quiz == "read":
                if json is not None:
                    raise AccountError("unsupported_cloud_operation")
                return self._call(path=path, method=method, expected_epoch=expected_epoch)
            model = {"preview": QuizPreview, "start": QuizStart, "answer": QuizAnswerBody,
                     "next": QuizNextBody, "abandon": QuizAbandonBody}[quiz]
            body = model.model_validate(json).model_dump(mode="json", exclude_none=True)
            return self._call(path=path, method=method, body=body, expected_epoch=expected_epoch)
        if method == "GET" and path == "/v1/points/save-counts" and json is None:
            from store import SaveCountScope
            scope = SaveCountScope.model_validate(params if params is not None else {}).model_dump(mode="json", exclude_none=True)
            values = {key: str(value).lower() if isinstance(value, bool) else value for key, value in scope.items()}
            return self._call(path=path, method=method, params=values, expected_epoch=expected_epoch)
        if (method == "POST" and isinstance(path, str) and re.fullmatch(r"/v1/points/[1-9][0-9]{0,15}/view", path)
                and int(path.split("/")[-2]) <= 9007199254740991 and not params and json is None):
            return self._call(path=path, method=method, expected_epoch=expected_epoch)
        if method == "GET" and path == "/v1/activity" and json is None:
            from activity import ActivityScope
            scope = ActivityScope.model_validate(params if params is not None else {})
            return self._call(path=path, method=method, params=scope.model_dump(exclude_none=True), activity=True,
                              expected_epoch=expected_epoch, budget=5)
        if method == "POST" and path == "/v1/activity/events" and not params:
            from activity import ActivityEvents
            batch = ActivityEvents.model_validate(json)
            return self._call(path=path, method=method, body=batch.model_dump(mode="json"), activity=True,
                              expected_epoch=expected_epoch, budget=2)
        if method == "POST" and path == "/v1/desktop-imports" and not params:
            return self._call(path=path, method=method, body=_import_payload(json), expected_epoch=expected_epoch)
        valid = path in ("/v1/changes", "/v1/languages", "/v1/settings") if isinstance(path, str) else False
        if isinstance(path, str) and re.fullmatch(r"/v1/points/[1-9][0-9]{0,15}", path):
            valid = int(path.rsplit("/", 1)[1]) <= 9007199254740991
        if method != "GET" or not valid or params or json is not None:
            raise AccountError("unsupported_cloud_operation")
        return self._call(path=path, expected_epoch=expected_epoch)

    def request_audio(self, record_id, *, expected_epoch=None, quiz_session_id=None, quiz_question_id=None):
        from quiz_models import QuizAudioContext
        if type(record_id) is not int or not 0 < record_id <= 9007199254740991:
            raise AccountError("unsupported_cloud_operation")
        try:
            context = QuizAudioContext(quiz_session_id=quiz_session_id, quiz_question_id=quiz_question_id)
        except ValueError:
            raise AccountError("unsupported_cloud_operation") from None
        if context.quiz_session_id is None:
            path = f"/v1/points/{record_id}/audio"
        else:
            if type(expected_epoch) is not int or expected_epoch < 0:
                raise AccountError("connection_epoch_required")
            path = f"/v1/quiz/sessions/{context.quiz_session_id}/questions/{context.quiz_question_id}/audio"
        return self._call(path=path, audio=True, expected_epoch=expected_epoch)

    def request_export_page(self, path, params=None, *, expected_epoch, budget, max_bytes):
        from cloud_exports import ExportPageQuery, MAX_SOURCE_BYTES, EXPORT_BUDGET
        if (path not in ("/v1/points", "/v1/changes") or type(expected_epoch) is not int or expected_epoch < 0
                or type(budget) not in (int, float)
                or not 0 < budget <= EXPORT_BUDGET or type(max_bytes) is not int or not 0 < max_bytes <= MAX_SOURCE_BYTES):
            raise AccountError("unsupported_cloud_operation")
        if path == "/v1/changes":
            if params:
                raise AccountError("unsupported_cloud_operation")
            values = None
        else:
            values = ExportPageQuery.model_validate(params if params is not None else {}).model_dump(exclude_none=True)
        return self._call(path=path, params=values, export_page=True, budget=budget,
                          max_bytes=max_bytes, expected_epoch=expected_epoch)

    def close(self):
        """Release this process's callback/worker, without signing other clients out."""
        with self._lock:
            if self._closed:
                return
            self._closed = True
            if self._login_future:
                self._login_future.cancel()
            loop, thread = self._loop, self._thread
        if loop:
            async def shutdown():
                current = asyncio.current_task()
                pending = [task for task in asyncio.all_tasks() if task is not current]
                for task in pending:
                    task.cancel()
                if pending:
                    await asyncio.gather(*pending, return_exceptions=True)
                if self._http_client is not None:
                    await self._http_client.aclose()
                    self._http_client = None
                self._metadata_cache = None
            try:
                asyncio.run_coroutine_threadsafe(shutdown(), loop).result(timeout=2)
            except Exception:
                pass
            loop.call_soon_threadsafe(loop.stop)
            thread.join(timeout=2)
