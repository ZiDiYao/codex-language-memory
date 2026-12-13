"""Isolated OAuth/Keychain tests: no Auth0, real listener, user files or Keychain."""
import asyncio
import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from datetime import timedelta
import fcntl
import json
import logging
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import httpx
from mcp.shared.auth import OAuthToken

import desktop_account as account


class MemoryKeyring:
    def __init__(self):
        self.items = {}

    def get_password(self, service, username):
        return self.items.get((service, username))

    def set_password(self, service, username, password):
        self.items[service, username] = password

    def delete_password(self, service, username):
        self.items.pop((service, username), None)


def access_token(subject="learner", expiry=None):
    payload = {"iss": account.ISSUER, "sub": subject, "aud": account.RESOURCE,
               "exp": time.time() + 3600 if expiry is None else expiry,
               "scope": account.SCOPES}
    encode = lambda value: base64.urlsafe_b64encode(json.dumps(value).encode()).decode().rstrip("=")
    return encode({"alg": "RS256", "kid": "test"}) + "." + encode(payload) + ".mock-signature"


class FakeCallback:
    def __init__(self, timeout):
        self.expected_state = None
        self.issuer_required = True
        self.closed = False

    async def start(self):
        return "http://127.0.0.1:49123/oauth/callback"

    async def wait(self):
        return "mock-code", self.expected_state

    async def close(self):
        self.closed = True


class AudioStream(httpx.AsyncByteStream):
    def __init__(self, chunks, *, entered=None, release=None):
        self.chunks, self.entered, self.release = chunks, entered, release
        self.chunks_read = 0
        self.closed = False

    async def __aiter__(self):
        if self.entered:
            self.entered.set()
            while not self.release.is_set():
                await asyncio.sleep(0.002)
        for chunk in self.chunks:
            self.chunks_read += 1
            yield chunk

    async def aclose(self):
        self.closed = True


class MockCloud:
    def __init__(self):
        self.registrations = []
        self.exchanges = []
        self.calls = []
        self.refresh_failure = False
        self.tool_error = False
        self.metadata_override = {}
        self.tool_entered = None
        self.tool_release = None
        self.subject = "learner"
        self.subjects = []
        self.revocations = []
        self.revoke_failure = False
        self.revoke_redirect = False
        self.unexpected_urls = []
        self.imports = []
        self.import_status = 200
        self.requests = []
        self.point_metadata_requests = []
        self.lightweight_capture = False
        self.single_call_status = 200
        self.audio_requests = []
        self.audio_status = 200
        self.audio_headers = {"Content-Type": "audio/wav"}
        self.audio_stream = None

    async def __call__(self, request):
        url = str(request.url)
        self.requests.append((request.method, request.url.path))
        if url == account.PRM:
            return httpx.Response(200, json={"resource": account.RESOURCE, "authorization_servers": [account.ISSUER],
                                              "scopes_supported": ["memory:read", "memory:write"]})
        if url in (account.DISCOVERY, account.ISSUER + ".well-known/oauth-authorization-server"):
            return httpx.Response(200, json={"issuer": account.ISSUER, "authorization_endpoint": account.AUTHORIZE,
                "token_endpoint": account.TOKEN, "registration_endpoint": account.REGISTER,
                "revocation_endpoint": account.REVOKE,
                "code_challenge_methods_supported": ["S256"], "token_endpoint_auth_methods_supported": ["none"],
                "authorization_response_iss_parameter_supported": True, **self.metadata_override})
        if url == account.REGISTER:
            metadata = json.loads(request.content)
            self.registrations.append(metadata)
            return httpx.Response(201, json={**metadata, "client_id": f"mock-public-client-{len(self.registrations)}"})
        if url == account.TOKEN:
            form = parse_qs(request.content.decode())
            self.exchanges.append(form)
            if self.refresh_failure:
                return httpx.Response(400, json={"error": "invalid_grant", "private": "never-log-this-token-body"})
            return httpx.Response(200, json={"access_token": access_token(self.subject), "expires_in": 3600,
                "refresh_token": "mock-refresh-secret-" + self.subject, "token_type": "Bearer", "scope": account.SCOPES})
        if url == account.REVOKE:
            self.revocations.append({"url": url, "body": parse_qs(request.content.decode()),
                                     "authorization": request.headers.get("authorization")})
            if self.revoke_failure:
                raise httpx.ConnectError("mock offline", request=request)
            if self.revoke_redirect:
                return httpx.Response(307, headers={"Location": "https://evil.example/revoke"})
            return httpx.Response(200)
        if request.url.host == urlsplit(account.API_ORIGIN).hostname:
            if not request.headers.get("authorization"):
                return httpx.Response(401, headers={"WWW-Authenticate": 'Bearer resource_metadata="' + account.PRM + '"'})
            if request.url.path.startswith("/v1/"):
                if request.url.path == "/v1/points/save-counts" or request.url.path.endswith("/view"):
                    self.point_metadata_requests.append({"method": request.method, "path": request.url.path,
                        "params": dict(request.url.params), "body": request.content})
                    if request.url.path == "/v1/points/save-counts":
                        return httpx.Response(200, json={"total": 7, "once": 3, "repeated": 4})
                    return httpx.Response(200, json={"status": "recorded",
                        "record_id": int(request.url.path.split("/")[-2]), "viewed": True})
                if request.url.path.endswith("/audio"):
                    self.audio_requests.append(request)
                    values = {"stream": self.audio_stream} if self.audio_stream is not None else {"content": b"RIFF-fixture-audio"}
                    return httpx.Response(self.audio_status, headers=self.audio_headers, **values)
                tools = {"/v1/settings": "get_settings", "/v1/scenes": "list_scenes", "/v1/points": "find_points", "/v1/captures": "save_points", "/v1/observations": "capture_points", "/v1/observations/context": "capture_and_context"}
                if request.url.path in tools:
                    name = tools[request.url.path]
                    payload = request.headers["authorization"].split(".")[1]
                    self.subjects.append(json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))["sub"])
                    arguments = json.loads(request.content) if request.method == "POST" else dict(request.url.params)
                    self.calls.append({"name": name, "arguments": arguments})
                    if self.tool_entered:
                        self.tool_entered.set()
                        while not self.tool_release.is_set():
                            await asyncio.sleep(0.01)
                    if self.tool_error:
                        return httpx.Response(503, json={"error": "unavailable"})
                    if name == "get_settings":
                        return httpx.Response(200, json={"enabled": True, **({"_capabilities": {"lightweight_capture": True}} if self.lightweight_capture else {})})
                    if name == "list_scenes":
                        return httpx.Response(200, json={"scenes": [{"name": "Food & cooking", "count": 1}], "total": 1})
                    if name == "find_points":
                        return httpx.Response(200, json={"records": [], "has_more": False, "next_cursor": None})
                    if name == "capture_and_context":
                        return httpx.Response(self.single_call_status, json={"status": "processed", "results": [],
                            "replayed": False, "_context": {"enabled": True, "enabled_types": ["word"],
                                "first_language": "fr", "explanation_language": "ja"}})
                    return httpx.Response(200, json={"status": "processed", "results": [], "replayed": False})
                if request.url.path == "/v1/desktop-imports":
                    self.imports.append({"method": request.method, "body": json.loads(request.content)})
                    return httpx.Response(self.import_status, json={"status": "imported" if self.import_status == 200 else "failed",
                        "error": None if self.import_status == 200 else "import_source_conflict"})
                if request.url.path == "/v1/points/999":
                    return httpx.Response(404, json={"status": "not_found"})
                return httpx.Response(200, json={"content": 3, "preferences": 2})
            message = json.loads(request.content)
            if "id" not in message:
                return httpx.Response(202)
            method = message["method"]
            if method == "initialize":
                result = {"protocolVersion": message["params"]["protocolVersion"], "capabilities": {"tools": {}},
                          "serverInfo": {"name": "Sayrove Test", "version": "1"}}
            elif method == "tools/call":
                self.calls.append(message["params"])
                payload = request.headers["authorization"].split(".")[1]
                self.subjects.append(json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))["sub"])
                if self.tool_entered:
                    self.tool_entered.set()
                    while not self.tool_release.is_set():
                        await asyncio.sleep(0.01)
                result = {"content": [], "structuredContent": {"enabled": True}, "isError": self.tool_error}
            elif method == "tools/list":
                result = {"tools": [{"name": "get_settings", "inputSchema": {"type": "object"}}]}
            else:
                raise AssertionError("unexpected MCP method")
            return httpx.Response(200, json={"jsonrpc": "2.0", "id": message["id"], "result": result},
                                  headers={"Content-Type": "application/json"})
        self.unexpected_urls.append(url)
        raise AssertionError("network destination outside fixture")


class DesktopAccountTests(unittest.TestCase):
    def test_capture_context_reads_preferences_and_capability_without_scene_or_mcp_calls(self):
        self.login()
        self.cloud.lightweight_capture = True
        before = len(self.cloud.requests)
        result = self.manager.capture_context(expected_epoch=self.manager.status()["epoch"])
        self.assertTrue(result["enabled"])
        self.assertEqual(result["_capture"]["scene_names"], [])
        self.assertTrue(result["_capture"]["lightweight_capture"])
        self.assertIn("learning_profile", result["_capture"]["unsupported"])
        self.assertEqual(self.cloud.requests[before:], [("GET", "/v1/settings")])
        self.assertLess(result["_timing"]["total_ms"], result["_timing"]["deadline_ms"])

    def test_older_backend_does_not_advertise_unsupported_lightweight_capture(self):
        self.login()
        result = self.manager.capture_context(expected_epoch=self.manager.status()["epoch"])
        self.assertFalse(result["_capture"]["lightweight_capture"])

    def test_hot_tools_reuse_validated_metadata_and_use_authenticated_rest(self):
        self.login()
        before = len(self.cloud.requests)
        self.manager.call_tool("find_points", {"language": "en", "include_variants": True, "status": "new", "cursor": "opaque/+=="})
        result = self.manager.call_tool("save_points", {"request_id": "perf-idempotent", "items": [], "source": "automatic"})
        self.assertEqual(self.cloud.requests[before:], [("GET", "/v1/points"), ("POST", "/v1/captures")])
        self.assertEqual(self.cloud.calls[-2]["arguments"]["include_variants"], "true")
        self.assertEqual(self.cloud.calls[-2]["arguments"]["cursor"], "opaque/+==")
        self.assertEqual(self.cloud.calls[-1]["arguments"]["request_id"], "perf-idempotent")
        self.assertEqual(result["status"], "processed")
        self.assertEqual(result["_timing"]["deadline_ms"], 1500)

    def test_each_remote_request_reads_credential_envelope_once_without_cross_request_cache(self):
        self.login()
        with patch.object(self.keyring, "get_password", wraps=self.keyring.get_password) as read:
            self.assertEqual(self.manager.call_tool("get_settings"), {"enabled": True})
            self.assertEqual(read.call_count, 1)
            self.assertEqual(self.manager.call_tool("get_settings"), {"enabled": True})
            self.assertEqual(read.call_count, 2, "a new request must observe current cross-process credentials")

    def test_request_snapshot_refresh_persists_and_reuses_updated_credentials(self):
        self.login()
        self.expire()
        with patch.object(self.keyring, "get_password", wraps=self.keyring.get_password) as read:
            self.assertEqual(self.manager.call_tool("get_settings"), {"enabled": True})
            self.assertEqual(read.call_count, 1, "SDK initialization and refresh must share this request snapshot")
        self.assertEqual(sum(form["grant_type"] == ["refresh_token"] for form in self.cloud.exchanges), 1)
        self.assertGreater(self.manager.credentials.read()["expires_at"], time.time() + 3000)

    def test_request_snapshot_rejects_an_epoch_change_even_after_loading_credentials(self):
        self.login()
        storage = account.KeychainTokenStorage(self.manager.credentials, self.manager.state,
            self.manager.status()["epoch"], request_scoped=True)
        self.assertIsNotNone(asyncio.run(storage.get_tokens()))
        self.manager.disconnect()
        with self.assertRaises(account.AccountError) as raised:
            asyncio.run(storage.get_client_info())
        self.assertEqual(raised.exception.code, "account_changed")
        with self.assertRaises(account.AccountError):
            asyncio.run(storage.set_tokens(OAuthToken(access_token=access_token(), expires_in=300)))

    def test_failed_native_write_does_not_publish_unpersisted_request_snapshot(self):
        self.login()
        storage = account.KeychainTokenStorage(self.manager.credentials, self.manager.state,
            self.manager.status()["epoch"], request_scoped=True)
        original = asyncio.run(storage.get_tokens())
        replacement = OAuthToken(access_token=access_token(expiry=time.time() + 5000), expires_in=5000)
        with patch.object(storage.credentials, "write", side_effect=account.AccountError("credential_store_unavailable")):
            with self.assertRaises(account.AccountError):
                asyncio.run(storage.set_tokens(replacement))
        self.assertEqual(asyncio.run(storage.get_tokens()).access_token, original.access_token)
        self.assertEqual(self.manager.credentials.read()["tokens"]["access_token"], original.access_token)

    def test_audio_refresh_is_serialized_but_synthesis_does_not_block_other_captures(self):
        refresh_lock_checks, audio_lock_checks = [], []
        def operation_held():
            # A separately opened descriptor detects the same cross-process lock
            # used by production managers without relying on timing assertions.
            with self.state_path.with_suffix(".operation.lock").open("a") as lock:
                try:
                    fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    return True
                fcntl.flock(lock.fileno(), fcntl.LOCK_UN)
                return False
        async def transport(request):
            if str(request.url) == account.TOKEN and parse_qs(request.content.decode()).get("grant_type") == ["refresh_token"]:
                refresh_lock_checks.append(operation_held())
            if request.url.path.endswith("/audio"):
                audio_lock_checks.append(operation_held())
            return await self.cloud(request)
        self.transport = httpx.MockTransport(transport)
        self.manager.http_transport = self.transport
        self.login()
        self.expire()
        other = self.new_manager()
        entered, release = threading.Event(), threading.Event()
        stream = AudioStream([b"RIFF-fixture-audio"], entered=entered, release=release)
        self.cloud.audio_stream = stream
        with ThreadPoolExecutor(max_workers=2) as workers:
            audio = workers.submit(self.manager.request_audio, 7, expected_epoch=self.manager.status()["epoch"])
            try:
                self.assertTrue(entered.wait(2), "audio stream must start")
                capture = workers.submit(other.call_tool, "capture_and_context", {
                    "request_id": "during-speech-001", "items": [{"kind": "word", "language": "en", "title": "secure"}]})
                self.assertEqual(capture.result(timeout=2)["status"], "processed")
                self.assertFalse(audio.done(), "capture completes while synthesis is still waiting")
            finally:
                release.set()
            self.assertEqual(audio.result(timeout=3)["status"], "ok")
        self.assertEqual(refresh_lock_checks, [True], "refresh stays inside the cross-process operation lock")
        self.assertEqual(audio_lock_checks, [False], "the fixed bearer stream must release that lock")
        self.assertEqual(len(self.cloud.audio_requests), 1)
        self.assertTrue(stream.closed)

    def test_audio_unauthorized_after_pre_auth_does_not_refresh_or_replay(self):
        self.login()
        self.expire()
        self.cloud.audio_status = 401
        with self.assertRaises(account.AccountError) as raised:
            self.manager.request_audio(7, expected_epoch=self.manager.status()["epoch"])
        self.assertEqual(raised.exception.code, "authentication_required")
        self.assertEqual(sum(form["grant_type"] == ["refresh_token"] for form in self.cloud.exchanges), 1)
        self.assertEqual(len(self.cloud.audio_requests), 1, "audio GET cannot refresh or replay outside the lock")
        self.assertEqual(self.manager.status()["state"], "signed_out")

    def test_audio_bytes_are_discarded_after_account_epoch_changes_during_stream(self):
        self.login()
        epoch = self.manager.status()["epoch"]
        entered, release = threading.Event(), threading.Event()
        stream = AudioStream([b"RIFF-fixture-audio"], entered=entered, release=release)
        self.cloud.audio_stream = stream
        with ThreadPoolExecutor(max_workers=1) as workers:
            pending = workers.submit(self.manager.request_audio, 7, expected_epoch=epoch)
            try:
                self.assertTrue(entered.wait(2))
                with self.manager.state.locked() as state:
                    state.update(epoch=epoch + 1, state="signed_out")
            finally:
                release.set()
            with self.assertRaises(account.AccountError) as raised:
                pending.result(timeout=3)
        self.assertEqual(raised.exception.code, "account_changed")
        self.assertEqual(self.manager.status()["state"], "signed_out")
        self.assertTrue(stream.closed)

    def test_audio_422_error_json_is_bounded_to_four_kib(self):
        self.login()
        for declared in (None, "4097"):
            stream = AudioStream([b"x" * 4097, b"must-not-be-read"])
            self.cloud.audio_status = 422
            self.cloud.audio_stream = stream
            self.cloud.audio_headers = {"Content-Type": "application/json"}
            if declared:
                self.cloud.audio_headers["Content-Length"] = declared
            with self.subTest(declared_length=declared):
                self.assertEqual(self.manager.request_audio(7), {"status": "failed", "error": "speech_unavailable"})
                self.assertEqual(stream.chunks_read, 0 if declared else 1)
                self.assertTrue(stream.closed)

    def test_lightweight_capture_uses_one_rest_write_with_original_payload_and_short_deadline(self):
        self.login()
        before = len(self.cloud.requests)
        args = {"request_id": "raw-observation", "items": [{"kind": "word", "language": "en", "title": "celery", "context": "芹菜的英文咋说"}]}
        result = self.manager.call_tool("capture_points", args, expected_epoch=self.manager.status()["epoch"])
        self.assertEqual(self.cloud.requests[before:], [("POST", "/v1/observations")])
        self.assertEqual(self.cloud.calls[-1], {"name": "capture_points", "arguments": args})
        self.assertEqual(result["_timing"]["deadline_ms"], 1500)
        self.assertTrue(self.manager._last_capture_timing["response_received"])

    def test_expired_metadata_is_revalidated_before_sending_credentials(self):
        self.login()
        value = self.manager._metadata_cache
        self.manager._metadata_cache = (value[0], 0, *value[2:])
        self.cloud.metadata_override["token_endpoint"] = "https://evil.example/token"
        count = len(self.cloud.calls)
        with self.assertRaises(account.AccountError) as raised:
            self.manager.call_tool("get_settings")
        self.assertEqual(raised.exception.code, "oauth_configuration_invalid")
        self.assertEqual(len(self.cloud.calls), count)
        self.assertEqual(self.cloud.unexpected_urls, [])

    def test_single_call_capture_has_one_post_and_returns_confirmed_context(self):
        self.login()
        before = len(self.cloud.requests)
        args = {"request_id": "combined-observation", "items": [{"kind": "word", "language": "en", "title": "celery"}]}
        result = self.manager.call_tool("capture_and_context", args, expected_epoch=self.manager.status()["epoch"])
        self.assertEqual(self.cloud.requests[before:], [("POST", "/v1/observations/context")])
        self.assertEqual(self.cloud.calls[-1], {"name": "capture_and_context", "arguments": args})
        self.assertEqual(result["_context"]["first_language"], "fr")
        self.assertEqual(result["_context"]["explanation_language"], "ja")
        self.assertEqual(result["_timing"]["deadline_ms"], 1500)

    def test_single_call_old_backend_returns_definitive_unavailable_without_legacy_write(self):
        self.login()
        for status in (404, 405):
            self.cloud.single_call_status = status
            before = len(self.cloud.requests)
            result = self.manager.call_tool("capture_and_context", {"request_id": "old-backend-route", "items": []})
            self.assertEqual(result["error"], "single_call_unavailable")
            self.assertEqual(self.cloud.requests[before:], [("POST", "/v1/observations/context")])

    def test_single_call_timeout_never_retries_another_capture_route(self):
        self.login()
        self.manager.capture_timeout = 0.05
        self.cloud.tool_entered, self.cloud.tool_release = threading.Event(), threading.Event()
        before = len(self.cloud.requests)
        with self.assertRaises(account.AccountError) as raised:
            self.manager.call_tool("capture_and_context", {"request_id": "combined-timeout", "items": []})
        self.assertEqual(raised.exception.code, "capture_budget_exceeded")
        self.assertEqual(self.cloud.requests[before:], [("POST", "/v1/observations/context")])
        self.assertFalse(self.manager._last_capture_timing["response_received"])
        self.cloud.tool_release.set()

    def test_automatic_capture_has_a_bounded_wait_and_no_synchronous_retry(self):
        self.login()
        self.manager.capture_timeout = 0.05
        self.cloud.tool_entered, self.cloud.tool_release = threading.Event(), threading.Event()
        started = time.monotonic()
        with self.assertRaises(account.AccountError) as raised:
            self.manager.call_tool("save_points", {"request_id": "bounded-save", "items": [], "source": "automatic"})
        self.assertEqual(raised.exception.code, "capture_budget_exceeded")
        self.assertLess(time.monotonic() - started, 1)
        self.assertEqual(sum(call["name"] == "save_points" for call in self.cloud.calls), 1)
        self.assertFalse(self.manager._last_capture_timing["response_received"])
        self.assertEqual(self.manager.status()["state"], "connected")
        self.cloud.tool_entered = None
        self.assertTrue(self.manager.call_tool("get_settings")["enabled"])

    def test_capture_context_refreshes_tokens_once_and_rejects_old_account_epoch(self):
        self.login()
        self.expire()
        epoch = self.manager.status()["epoch"]
        self.manager.capture_context(expected_epoch=epoch)
        self.assertEqual(sum(form["grant_type"] == ["refresh_token"] for form in self.cloud.exchanges), 1)
        self.manager.disconnect()
        # Logout intentionally revokes in the background (discovery + revoke).
        # Finish that work before proving stale-epoch capture sends no requests.
        self.wait_revocations()
        count = len(self.cloud.requests)
        with self.assertRaises(account.AccountError) as raised:
            self.manager.capture_context(expected_epoch=epoch)
        self.assertEqual(raised.exception.code, "account_changed")
        self.assertEqual(len(self.cloud.requests), count)

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="sayrove-account-test-")
        self.addCleanup(self.temporary.cleanup)
        self.state_path = Path(self.temporary.name) / "account.json"
        self.keyring = MemoryKeyring()
        self.credentials = account.KeychainCredentials(self.keyring)
        self.cloud = MockCloud()
        self.transport = httpx.MockTransport(self.cloud)
        self.manager = self.new_manager()

    def new_manager(self):
        manager = account.AccountManager(state_path=self.state_path, credentials=self.credentials,
                                         http_transport=self.transport, request_timeout=3, login_timeout=3,
                                         cloud_only=False)
        self.addCleanup(manager.close)
        return manager

    def wait_revocations(self, manager=None):
        manager = manager or self.manager
        for future in list(manager._revocations):
            future.result(timeout=6)

    def login(self):
        with patch.object(account, "_Loopback", FakeCallback):
            self.manager.begin_login()
            self.manager._login_future.result(timeout=5)
        self.assertEqual(self.manager.status()["state"], "connected", self.manager.status())

    def expire(self):
        value = self.manager.credentials.read()
        value["expires_at"] = time.time() - 20
        self.manager.credentials.write(value)

    def test_interactive_mcp_session_uses_login_deadline_and_rpc_uses_request_deadline(self):
        self.manager.login_timeout, self.manager.request_timeout = 300, 30
        deadlines, calls = [], []
        client, read, write = object(), object(), object()

        @asynccontextmanager
        async def fake_client(provider):
            yield client

        @asynccontextmanager
        async def fake_transport(url, *, http_client):
            self.assertEqual(url, account.RESOURCE)
            self.assertIs(http_client, client)
            yield read, write, lambda: None

        class Session:
            def __init__(self, receive, send, *, read_timeout_seconds):
                if receive is not read or send is not write:
                    raise AssertionError("incorrect transport streams")
                deadlines.append(read_timeout_seconds)
            async def __aenter__(self): return self
            async def __aexit__(self, *args): pass
            async def initialize(self): calls.append("initialize")
            async def call_tool(self, name, arguments):
                calls.append((name, arguments))
                return SimpleNamespace(isError=False, structuredContent={"enabled": True})

        async def check():
            self.assertEqual(await self.manager._mcp(SimpleNamespace(interactive=True)), {})
            self.assertEqual(await self.manager._mcp(SimpleNamespace(interactive=False), "get_settings", {}),
                             {"enabled": True})

        with patch.object(self.manager, "_client", fake_client), \
             patch.object(account, "streamable_http_client", fake_transport), \
             patch.object(account, "ClientSession", Session):
            asyncio.run(check())
        self.assertEqual(deadlines, [timedelta(seconds=300), timedelta(seconds=30)])
        self.assertEqual(calls, ["initialize", "initialize", ("get_settings", {})])

    def test_default_local_login_exact_resource_dcr_scopes_and_no_secret_file(self):
        self.assertEqual(self.manager.status()["mode"], "local")
        self.assertEqual(self.keyring.items, {})
        self.login()
        self.assertEqual(len(self.cloud.registrations), 1)
        registration = self.cloud.registrations[0]
        self.assertEqual(registration["redirect_uris"], ["http://127.0.0.1:49123/oauth/callback"])
        self.assertEqual(registration["token_endpoint_auth_method"], "none")
        self.assertEqual(registration["application_type"], "native")
        self.assertEqual(registration["scope"], account.SCOPES)
        self.assertNotIn("openid", registration["scope"])
        exchange = self.cloud.exchanges[0]
        self.assertEqual(exchange["resource"], [account.RESOURCE])
        self.assertIn("code_verifier", exchange)
        self.assertNotIn("client_secret", exchange)
        self.assertEqual(self.manager.call_tool("get_settings", {}), {"enabled": True})
        public = self.manager.status()
        self.assertNotIn("authorization_url", public)
        for file in Path(self.temporary.name).iterdir():
            text = file.read_text()
            self.assertNotIn("mock-refresh-secret", text)
            self.assertNotIn("mock-public-client", text)
            self.assertNotIn("access_token", text)
            self.assertEqual(file.stat().st_mode & 0o077, 0)

    def test_production_defaults_to_cloud_signed_out_and_migrates_legacy_local_once(self):
        fresh = account.AccountManager(state_path=Path(self.temporary.name) / "fresh.json", credentials=self.credentials)
        self.addCleanup(fresh.close)
        self.assertEqual((fresh.status()["mode"], fresh.status()["state"], fresh.status()["epoch"]),
                         ("cloud", "signed_out", 0))
        legacy_epoch = self.manager.status()["epoch"]
        upgraded = account.AccountManager(state_path=self.state_path, credentials=self.credentials)
        self.addCleanup(upgraded.close)
        self.assertEqual((upgraded.status()["mode"], upgraded.status()["state"], upgraded.status()["epoch"]),
                         ("cloud", "signed_out", legacy_epoch + 1))
        with self.assertRaises(account.AccountError) as raised:
            upgraded.use_local()
        self.assertEqual(raised.exception.code, "unsupported_cloud_operation")
        self.assertEqual(upgraded.status()["epoch"], legacy_epoch + 1)
        again = account.AccountManager(state_path=self.state_path, credentials=self.credentials)
        self.addCleanup(again.close)
        self.assertEqual(again.status()["epoch"], legacy_epoch + 1)
        self.assertFalse(again.status()["capabilities"]["export"])
        self.assertEqual(self.keyring.items, {}, "mode conversion must not access or create credentials")

    def test_account_fingerprint_is_internal_stable_and_bound_to_expected_epoch(self):
        self.login()
        epoch = self.manager.status()["epoch"]
        fingerprint = self.manager.account_fingerprint(expected_epoch=epoch)
        self.assertRegex(fingerprint, r"^[0-9a-f]{64}$")
        self.assertNotIn(fingerprint, json.dumps(self.manager.status()))
        upgraded = account.AccountManager(state_path=self.state_path, credentials=self.credentials,
                                         http_transport=self.transport, request_timeout=3)
        self.addCleanup(upgraded.close)
        self.assertEqual(upgraded.status()["state"], "connected", "existing cloud login must survive upgrade")
        self.assertEqual(upgraded.account_fingerprint(expected_epoch=epoch), fingerprint)
        self.expire()
        self.manager.call_tool("get_settings")
        self.assertEqual(self.manager.account_fingerprint(expected_epoch=epoch), fingerprint)
        self.manager.disconnect()
        with self.assertRaises(account.AccountError) as raised:
            self.manager.account_fingerprint(expected_epoch=epoch)
        self.assertEqual(raised.exception.code, "account_changed")
        self.cloud.subject = "second-account"
        self.login()
        self.assertNotEqual(self.manager.account_fingerprint(), fingerprint)

    def test_desktop_import_is_authenticated_exact_post_and_conflicts_remain_business_results(self):
        payload = {"schema_version": 1, "source_id": "c60abe6f-7dd4-4b39-9ebf-08262dd0a2a5", "tables": {
            name: [] for name in ("knowledge", "settings", "capture_preferences", "encounters", "review_events",
                                  "memory_states", "learner_preferences", "export_receipts", "study_sessions",
                                  "study_items", "study_answers")}}
        with self.assertRaises(account.AccountError):
            self.manager.request_api("POST", "/v1/desktop-imports", json=payload)
        self.login()
        epoch = self.manager.status()["epoch"]
        result = self.manager.request_api("POST", "/v1/desktop-imports", json=payload, expected_epoch=epoch)
        self.assertEqual(result["status"], "imported")
        self.assertEqual(self.cloud.imports, [{"method": "POST", "body": payload}])
        self.cloud.import_status = 409
        self.assertEqual(self.manager.request_api("POST", "/v1/desktop-imports", json=payload)["error"], "import_source_conflict")
        for method, path, body in [("GET", "/v1/desktop-imports", None), ("POST", "/v1/settings", payload),
                                   ("POST", "/v1/desktop-imports?user_id=x", payload),
                                   ("POST", "/v1/desktop-imports", {**payload, "user_id": "x"}),
                                   ("POST", "/v1/desktop-imports", {**payload, "source_id": "not-a-uuid"})]:
            with self.assertRaises(account.AccountError):
                self.manager.request_api(method, path, json=body)
        self.manager.disconnect()
        with self.assertRaises(account.AccountError) as raised:
            self.manager.request_api("POST", "/v1/desktop-imports", json=payload, expected_epoch=epoch)
        self.assertEqual(raised.exception.code, "account_changed")
        self.assertEqual(len(self.cloud.imports), 2)

    def test_refresh_after_process_restart_uses_absolute_expiry_and_existing_dcr_client(self):
        self.login()
        self.expire()
        other = self.new_manager()
        self.assertEqual(other.call_tool("get_settings"), {"enabled": True})
        self.assertEqual(len(self.cloud.registrations), 1)
        self.assertEqual(self.cloud.exchanges[-1]["grant_type"], ["refresh_token"])
        self.assertEqual(self.cloud.exchanges[-1]["resource"], [account.RESOURCE])

    def test_invalid_refresh_requires_explicit_reconnect_and_never_local_fallback(self):
        self.login()
        self.expire()
        self.cloud.refresh_failure = True
        with self.assertRaises(account.AccountError) as raised:
            self.manager.call_tool("get_settings")
        self.assertEqual(raised.exception.code, "authentication_required")
        state = self.manager.status()
        self.assertEqual((state["mode"], state["state"]), ("cloud", "signed_out"))
        self.assertNotIn("authorization_url", state)
        self.assertEqual(self.manager.credentials.read(), {})
        self.assertEqual(len(self.cloud.registrations), 1)

    def test_disconnect_and_use_local_invalidate_other_process_and_old_storage(self):
        self.login()
        other = self.new_manager()
        epoch = other.status()["epoch"]
        storage = account.KeychainTokenStorage(self.manager.credentials, self.manager.state, epoch)
        self.manager.disconnect()
        self.assertEqual(other.status()["mode"], "cloud")
        with self.assertRaises(account.AccountError):
            other.call_tool("get_settings", expected_epoch=epoch)
        with self.assertRaises(account.AccountError):
            asyncio.run(storage.set_tokens(OAuthToken(access_token=access_token(), expires_in=300)))
        self.assertEqual(self.manager.credentials.read(), {})
        self.manager.use_local()
        self.assertEqual(other.status()["mode"], "local")
        self.assertGreater(other.status()["epoch"], epoch)

    def test_stale_inflight_response_is_discarded_after_mode_change(self):
        self.login()
        self.cloud.tool_entered, self.cloud.tool_release = threading.Event(), threading.Event()
        with ThreadPoolExecutor() as workers:
            pending = workers.submit(self.manager.call_tool, "get_settings")
            self.assertTrue(self.cloud.tool_entered.wait(3))
            self.new_manager().use_local()
            self.cloud.tool_release.set()
            with self.assertRaises(account.AccountError) as raised:
                pending.result(timeout=5)
        self.assertEqual(raised.exception.code, "account_changed")

    def test_save_counts_and_point_view_use_exact_authenticated_rest_contracts(self):
        self.login()
        epoch = self.manager.status()["epoch"]
        result = self.manager.request_api("GET", "/v1/points/save-counts", params={"favorite": True, "viewed": False,
            "language": "en", "date_field": "created_at", "start_at": "2026-11-01T00:00:00Z"}, expected_epoch=epoch)
        self.assertEqual(result, {"total": 7, "once": 3, "repeated": 4})
        counts = self.cloud.point_metadata_requests[-1]
        self.assertEqual((counts["method"], counts["body"]), ("GET", b""))
        self.assertEqual(counts["params"]["favorite"], "true")
        self.assertEqual(counts["params"]["viewed"], "false")
        self.assertEqual(counts["params"]["start_at"], "2026-11-01T00:00:00Z")
        self.assertNotIn("end_at", counts["params"])
        self.assertEqual(self.manager.request_api("POST", "/v1/points/900/view", expected_epoch=epoch),
                         {"status": "recorded", "record_id": 900, "viewed": True})
        self.assertEqual(self.cloud.point_metadata_requests[-1], {"method": "POST", "path": "/v1/points/900/view", "params": {}, "body": b""})
        before = len(self.cloud.point_metadata_requests)
        for invalid in ({"min_encounters": 2}, {"max_encounters": None}, {"limit": 1}, {"cursor": "opaque"}, {"favorite": "true"}):
            with self.assertRaises(ValueError):
                self.manager.request_api("GET", "/v1/points/save-counts", params=invalid, expected_epoch=epoch)
        for method, path, body in (("GET", "/v1/points/900/view", None), ("POST", "/v1/points/900/view", {}),
                                    ("POST", "/v1/points/0/view", None), ("POST", "/v1/points/9007199254740992/view", None)):
            with self.assertRaises(ValueError):
                self.manager.request_api(method, path, json=body, expected_epoch=epoch)
        self.assertEqual(len(self.cloud.point_metadata_requests), before)
        self.manager.disconnect()
        for method, path in (("GET", "/v1/points/save-counts"), ("POST", "/v1/points/900/view")):
            with self.assertRaises(account.AccountError) as raised:
                self.manager.request_api(method, path, expected_epoch=epoch)
            self.assertEqual(raised.exception.code, "account_changed")
        self.assertEqual(len(self.cloud.point_metadata_requests), before)

    def test_rest_boundary_404_and_expected_epoch_reject_before_any_write(self):
        self.login()
        self.assertEqual(self.manager.request_api("GET", "/v1/changes"), {"content": 3, "preferences": 2})
        self.assertEqual(self.manager.request_api("GET", "/v1/points/999"), {"status": "not_found"})
        for method, path in [("POST", "/v1/changes"), ("GET", "https://evil.example/v1/changes"),
                             ("GET", "/v1/points/0"), ("GET", "/v1/points/9007199254740992"),
                             ("GET", "/v1/points/1?user_id=x"), ("GET", "/mcp")]:
            with self.assertRaises(account.AccountError):
                self.manager.request_api(method, path)
        old = self.manager.status()["epoch"]
        self.manager.disconnect()
        with self.assertRaises(account.AccountError) as raised:
            self.manager.call_tool("save_points", {"items": []}, expected_epoch=old)
        self.assertEqual(raised.exception.code, "account_changed")
        self.assertEqual(self.cloud.calls, [])

    def test_untrusted_discovery_endpoint_cannot_receive_registration_or_tokens(self):
        self.cloud.metadata_override["token_endpoint"] = "https://evil.example/token"
        with patch.object(account, "_Loopback", FakeCallback):
            self.manager.begin_login()
            self.manager._login_future.result(timeout=5)
        self.assertEqual(self.manager.status()["state"], "error")
        self.assertEqual(self.cloud.registrations, [])
        self.assertEqual(self.cloud.exchanges, [])

    def test_tool_error_is_explicit_and_contains_no_cloud_private_text(self):
        self.login()
        self.cloud.tool_error = True
        with self.assertRaises(account.AccountError) as raised:
            self.manager.call_tool("unsupported")
        self.assertEqual(str(raised.exception), "cloud_tool_failed")
        self.assertEqual(self.manager.status()["mode"], "cloud")
        self.assertEqual(self.manager.status()["state"], "connected")
        self.cloud.tool_error = False
        self.assertEqual(self.manager.call_tool("get_settings"), {"enabled": True})
        self.assertNotIn("error", self.manager.status())

    def test_login_timeout_clears_callback_url_and_is_explicitly_retryable(self):
        class NeverCallback(FakeCallback):
            async def wait(self):
                await asyncio.sleep(10)
        self.manager.login_timeout = 0.05
        with patch.object(account, "_Loopback", NeverCallback):
            self.manager.begin_login()
            self.manager._login_future.result(timeout=3)
        self.assertEqual(self.manager.status()["state"], "error")
        self.assertEqual(self.manager.status()["error"], "login_timeout")
        self.assertNotIn("authorization_url", self.manager.status())
        self.manager.login_timeout = 3
        self.login()
        self.assertEqual(len(self.cloud.registrations), 2, "a new login must register its own loopback redirect")

    def test_refresh_rotation_is_serialized_across_process_managers(self):
        self.login()
        self.expire()
        other = self.new_manager()
        with ThreadPoolExecutor() as workers:
            pending = [workers.submit(manager.call_tool, "get_settings") for manager in (self.manager, other)]
            self.assertEqual([future.result(timeout=5) for future in pending], [{"enabled": True}, {"enabled": True}])
        self.assertEqual(sum(form["grant_type"] == ["refresh_token"] for form in self.cloud.exchanges), 1)

    def test_refresh_cannot_switch_account_identity(self):
        self.login()
        value = self.manager.credentials.read()
        storage = account.KeychainTokenStorage(self.manager.credentials, self.manager.state, self.manager.status()["epoch"])
        with self.assertRaises(account.AccountError) as raised:
            asyncio.run(storage.set_tokens(OAuthToken(access_token=access_token("another-account"), expires_in=300)))
        self.assertEqual(raised.exception.code, "account_changed")
        self.assertEqual(self.manager.credentials.read(), value)

    def test_keychain_failure_does_not_select_local_or_write_credentials_to_state(self):
        class Unavailable:
            def get_password(self, *args): raise RuntimeError("private operating system error")
        manager = account.AccountManager(state_path=Path(self.temporary.name) / "unavailable.json",
                                        credentials=account.KeychainCredentials(Unavailable()), http_transport=self.transport)
        self.addCleanup(manager.close)
        with patch.object(account, "_Loopback", FakeCallback):
            manager.begin_login()
            manager._login_future.result(timeout=3)
        self.assertEqual(manager.status()["mode"], "cloud")
        self.assertEqual(manager.status()["error"], "credential_store_unavailable")
        self.assertNotIn("private operating", json.dumps(manager.status()))

    def test_failed_legacy_keychain_item_never_blocks_fresh_slot_or_restart(self):
        class BlockedOldItem(MemoryKeyring):
            def __init__(self, blocked):
                super().__init__()
                self.blocked, self.reads, self.deletes = blocked, [], []
            def get_password(self, service, username):
                self.reads.append(username)
                if username == self.blocked:
                    raise RuntimeError(-25293, "private old keychain error")
                return super().get_password(service, username)
            def delete_password(self, service, username):
                self.deletes.append(username)
                if username == self.blocked:
                    raise RuntimeError(-25293, "private old keychain error")
                super().delete_password(service, username)

        backend = BlockedOldItem("blocked-legacy")
        base = account.KeychainCredentials(backend, account="blocked-legacy")
        legacy = json.dumps({"epoch": 5, "client": {"client_id": "public-client-with-no-completed-login"}})
        backend.items[(base.service, base.account)] = legacy
        with self.manager.state.locked() as state:
            state.update(mode="cloud", state="error", epoch=5, error="credential_store_unavailable")
        manager = account.AccountManager(state_path=self.state_path, credentials=base, http_transport=self.transport,
                                         request_timeout=3, login_timeout=3)
        self.addCleanup(manager.close)
        with patch.object(account, "_Loopback", FakeCallback):
            manager.begin_login()
            manager._login_future.result(timeout=5)
        self.assertEqual(manager.status()["state"], "connected")
        self.assertEqual(manager.status()["epoch"], 6)
        slot = manager.state.read()["credential_slot"]
        self.assertRegex(slot, r"^[0-9a-f]{32}$")
        self.assertNotIn(slot, json.dumps(manager.status()))
        self.assertNotIn(base.account, backend.reads + backend.deletes)
        self.assertEqual(backend.items[(base.service, base.account)], legacy)
        restarted = account.AccountManager(state_path=self.state_path, credentials=base, http_transport=self.transport,
                                           request_timeout=3)
        self.addCleanup(restarted.close)
        self.assertEqual(restarted.credentials.account, manager.credentials.account)
        self.assertEqual(restarted.call_tool("get_settings"), {"enabled": True})
        self.assertEqual(len(self.cloud.registrations), 1)
        self.assertNotIn(base.account, backend.reads + backend.deletes)

    def test_each_retry_rotates_failed_connection_slot_without_reading_or_deleting_it(self):
        class Denied(MemoryKeyring):
            def __init__(self):
                super().__init__()
                self.blocked, self.attempted = None, []
            def get_password(self, service, username):
                self.attempted.append(username)
                if username == self.blocked:
                    raise RuntimeError(-128, "private denied detail")
                return super().get_password(service, username)
            def delete_password(self, service, username):
                self.attempted.append(username)
                if username == self.blocked:
                    raise RuntimeError(-128, "private denied detail")
                super().delete_password(service, username)
        backend = Denied()
        base = account.KeychainCredentials(backend)
        manager = account.AccountManager(state_path=self.state_path, credentials=base, http_transport=self.transport,
                                         request_timeout=3)
        self.addCleanup(manager.close)
        old_slot = "a" * 32
        backend.blocked = base.for_slot(old_slot).account
        backend.items[(base.service, backend.blocked)] = "blocked old envelope"
        with manager.state.locked() as state:
            # A credential error may retain an otherwise-connected account, so
            # both the state and the error code must inform reconnect cleanup.
            state.update(mode="cloud", state="connected", epoch=5, error="credential_store_denied", credential_slot=old_slot)
        manager.disconnect()
        self.assertEqual(manager.status()["state"], "signed_out")
        with patch.object(account, "_Loopback", FakeCallback):
            manager.begin_login()
            manager._login_future.result(timeout=5)
        self.assertEqual(manager.status()["state"], "connected")
        self.assertNotEqual(manager.state.read()["credential_slot"], old_slot)
        self.assertNotIn(backend.blocked, backend.attempted)
        self.assertIn((base.service, backend.blocked), backend.items)

    def test_legacy_connected_envelope_can_resume_before_explicit_slot_upgrade(self):
        self.login()
        legacy = self.manager.credentials.read()
        legacy["expires_at"] = time.time() - 20
        self.credentials.write(legacy)
        with self.manager.state.locked() as state:
            state.pop("credential_slot")
        restarted = self.new_manager()
        self.assertEqual(restarted.credentials.account, self.credentials.account)
        self.assertEqual(restarted.call_tool("get_settings"), {"enabled": True})
        self.assertEqual(self.cloud.exchanges[-1]["grant_type"], ["refresh_token"])
        self.assertEqual(len(self.cloud.registrations), 1)

    def test_keychain_os_status_classification_never_exposes_exception_strings(self):
        class WrappedFailure:
            def __init__(self, status): self.status = status
            def get_password(self, *args):
                try:
                    raise RuntimeError(self.status, "private-token-password-provider-response")
                except RuntimeError as error:
                    raise ValueError("private wrapper detail") from error
        for status, code in ((-128, "credential_store_denied"), (-25293, "credential_store_denied"),
                             (-25308, "credential_store_interaction_required"), (-67030, "credential_store_app_identity"),
                             (-25291, "credential_store_unavailable")):
            with self.subTest(status=status):
                manager = account.AccountManager(state_path=Path(self.temporary.name) / f"status-{status}.json",
                    credentials=account.KeychainCredentials(WrappedFailure(status)), http_transport=self.transport)
                self.addCleanup(manager.close)
                with patch.object(account, "_Loopback", FakeCallback):
                    manager.begin_login()
                    manager._login_future.result(timeout=5)
                public = manager.status()
                self.assertEqual(public["error"], code)
                self.assertEqual(public["credential_os_status"], status)
                self.assertNotIn("private", json.dumps(public))
                self.assertEqual(public["mode"], "cloud")

    def test_initial_token_error_body_never_reaches_sdk_or_transport_logs(self):
        messages = []
        class Capture(logging.Handler):
            def emit(self, record):
                messages.append(self.format(record))
        handler = Capture()
        root_logger = logging.getLogger()
        root_logger.addHandler(handler)
        self.addCleanup(lambda: root_logger.removeHandler(handler))
        self.cloud.refresh_failure = True
        with patch.object(account, "_Loopback", FakeCallback):
            self.manager.begin_login()
            self.manager._login_future.result(timeout=5)
        self.assertEqual(self.manager.status()["state"], "error")
        self.assertNotIn("never-log-this-token-body", "\n".join(messages))
        self.assertNotIn("mock-code", "\n".join(messages))
        self.assertNotIn("mock-refresh-secret", "\n".join(messages))
        # The filter is scoped to account tasks, not unrelated local SDK use.
        logging.getLogger("mcp.client.streamable_http").warning("unrelated-local-diagnostic")
        self.assertIn("unrelated-local-diagnostic", "\n".join(messages))

    def test_different_profiles_with_equal_epochs_never_share_or_delete_keychain_items(self):
        with patch.object(account.KeychainCredentials, "_keyring", return_value=self.keyring):
            def manager(path):
                result = account.AccountManager(state_path=path, http_transport=self.transport, request_timeout=3)
                self.addCleanup(result.close)
                return result
            first = manager(Path(self.temporary.name) / "first" / "account.json")
            second = manager(Path(self.temporary.name) / "second" / "account.json")
            def login(target):
                with patch.object(account, "_Loopback", FakeCallback):
                    target.begin_login()
                    target._login_future.result(timeout=5)
                self.assertEqual(target.status()["state"], "connected")
            self.cloud.subject = "first-account"
            login(first)
            self.cloud.subject = "second-account"
            login(second)
            self.assertEqual(first.status()["epoch"], second.status()["epoch"])
            self.assertNotEqual(first.credentials.account, second.credentials.account)
            self.assertEqual(len(self.keyring.items), 2)
            first.call_tool("get_settings")
            self.assertEqual(self.cloud.subjects[-1], "first-account")
            second.disconnect()
            self.wait_revocations(second)
            self.assertEqual(len(self.keyring.items), 1)
            self.assertEqual(self.cloud.revocations[-1]["body"]["client_id"], ["mock-public-client-2"])
            self.assertNotEqual(self.cloud.revocations[-1]["body"]["client_id"], ["mock-public-client-1"])
            first.call_tool("get_settings")
            self.assertEqual(self.cloud.subjects[-1], "first-account")
            self.assertEqual(first.status()["state"], "connected")

    def test_disconnect_revokes_only_old_client_after_local_invalidation_even_if_offline(self):
        self.login()
        old = self.manager.credentials.read()
        self.cloud.revoke_failure = True
        result = self.manager.disconnect()
        self.assertEqual((result["mode"], result["state"]), ("cloud", "signed_out"))
        self.assertEqual(self.manager.credentials.read(), {})
        self.wait_revocations()
        self.assertEqual(self.manager.status()["state"], "signed_out")
        request = self.cloud.revocations[-1]
        self.assertEqual(request["url"], account.REVOKE)
        self.assertIsNone(request["authorization"])
        self.assertEqual(request["body"], {"token": [old["tokens"]["refresh_token"]],
            "client_id": [old["client"]["client_id"]], "token_type_hint": ["refresh_token"]})

    def test_revocation_rejects_unverified_metadata(self):
        self.login()
        self.cloud.metadata_override["revocation_endpoint"] = "https://evil.example/revoke"
        self.manager.disconnect()
        self.wait_revocations()
        self.assertEqual(self.cloud.revocations, [])
        self.assertEqual(self.manager.status()["state"], "signed_out")

    def test_revocation_never_follows_a_token_bearing_307_redirect(self):
        self.login()
        self.cloud.revoke_redirect = True
        self.manager.disconnect()
        self.wait_revocations()
        self.assertEqual(len(self.cloud.revocations), 1)
        self.assertEqual(self.cloud.unexpected_urls, [])
        self.assertEqual(self.manager.status()["state"], "signed_out")


class LoopbackTests(unittest.IsolatedAsyncioTestCase):
    async def test_callback_rejects_wrong_host_state_issuer_duplicates_and_accepts_once(self):
        callback = account._Loopback(1)
        callback.port = 49123
        callback.expected_state = "random-state"
        callback.future = asyncio.get_running_loop().create_future()

        class Writer:
            def __init__(self): self.data = b""
            def write(self, value): self.data += value
            async def drain(self): pass
            def close(self): pass
            async def wait_closed(self): pass

        async def send(query, host="127.0.0.1:49123", path="/oauth/callback"):
            reader, writer = asyncio.StreamReader(), Writer()
            reader.feed_data(f"GET {path}?{query} HTTP/1.1\r\nHost: {host}\r\n\r\n".encode())
            reader.feed_eof()
            await callback._handle(reader, writer)
            return writer.data

        valid = "code=private-code&state=random-state&iss=https%3A%2F%2Flanguage-memory.ca.auth0.com%2F"
        for query, host, path in [(valid, "evil.example", "/oauth/callback"),
                                 (valid.replace("random-state", "wrong"), "127.0.0.1:49123", "/oauth/callback"),
                                 (valid.replace("language-memory.ca.auth0.com", "evil.example"), "127.0.0.1:49123", "/oauth/callback"),
                                 (valid + "&state=random-state", "127.0.0.1:49123", "/oauth/callback"),
                                 (valid, "127.0.0.1:49123", "/other")]:
            self.assertIn(b"400 Bad Request", await send(query, host, path))
            self.assertFalse(callback.future.done())
        response = await send(valid)
        self.assertIn(b"200 OK", response)
        self.assertNotIn(b"private-code", response)
        self.assertEqual(await callback.wait(), ("private-code", "random-state"))
        self.assertIn(b"400 Bad Request", await send(valid))


if __name__ == "__main__":
    unittest.main()
