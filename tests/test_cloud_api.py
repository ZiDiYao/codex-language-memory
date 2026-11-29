"""Offline HTTP/MCP acceptance tests with real RSA JWT signatures and isolated SQL storage."""

import asyncio
from dataclasses import replace
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

from cryptography.hazmat.primitives.asymmetric import rsa
import jwt
from sqlalchemy import text
from starlette.testclient import TestClient

from cloud.app import create_app, database_readiness
from cloud.auth import JWTVerifier
from cloud.config import CloudSettings
from cloud.database import create_database, create_session_factory
from cloud.models import Base
from cloud.repository import Repository


POINT = {
    "kind": "word", "language": "en", "title": "rinse", "sense_key": "clean-with-water",
    "meaning": "用清水冲洗", "explanation": "Rinse something with water means wash away soap or dirt.",
    "examples": [{"text": "Rinse your hands with water."}, {"text": "Rinse the cup before you use it."}],
    "scenes": ["Cleaning & hygiene"],
}


class OfflineJWKS(jwt.PyJWKClient):
    """Exercise the SDK's real JWKS key selection without network access."""

    def __init__(self, keys):
        super().__init__("https://issuer.example/jwks")
        self.keys = keys

    def fetch_data(self):
        return {"keys": self.keys}


class CloudAPITests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.private = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        cls.public_jwk = json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(cls.private.public_key()))
        cls.public_jwk.update(kid="test-key", alg="RS256", use="sig")

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.settings = CloudSettings(
            database_url="sqlite+pysqlite:///" + str(Path(directory.name) / "cloud.sqlite3"),
            public_url="http://localhost:8080", auth_issuer="https://issuer.example/",
            auth_audience="https://memory.example/mcp", auth_jwks_url="https://issuer.example/jwks",
            allow_insecure_local=True,
        )
        self.engine = create_database(self.settings.database_url, allow_sqlite=True)
        self.addCleanup(self.engine.dispose)
        Base.metadata.create_all(self.engine)
        sessions = create_session_factory(self.engine)
        self.factory = lambda principal: Repository(sessions, principal)
        self.verifier = JWTVerifier(self.settings, jwks_client=OfflineJWKS([self.public_jwk]))

        def readiness():
            with self.engine.connect() as connection:
                connection.execute(text("SELECT 1"))
            return True

        self.app = create_app(self.settings, self.factory, verifier=self.verifier, readiness=readiness)
        self.client = self.enterContext(TestClient(self.app, base_url=self.settings.public_url, raise_server_exceptions=False))

    def token(self, subject="alice", **claims):
        payload = {
            "iss": self.settings.auth_issuer, "sub": subject, "aud": self.settings.auth_audience,
            "iat": int(time.time()) - 1, "exp": int(time.time()) + 300,
            "scope": "memory:read memory:write", **claims,
        }
        return jwt.encode(payload, self.private, algorithm="RS256", headers={"kid": "test-key"})

    def headers(self, subject="alice", **claims):
        return {"Authorization": "Bearer " + self.token(subject, **claims)}

    def capture(self, subject="alice", request_id="capture-first", point=None):
        return self.client.post("/v1/captures", headers=self.headers(subject), json={
            "request_id": request_id, "items": [POINT if point is None else point],
        })

    def rpc(self, subject="alice", method="tools/list", params=None):
        return self.client.post("/mcp", headers={
            **self.headers(subject), "Accept": "application/json, text/event-stream",
            "MCP-Protocol-Version": "2025-03-26",
        }, json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}})

    def test_health_metadata_and_all_data_endpoints_require_authentication(self):
        self.assertEqual(self.client.get("/healthz").json(), {"status": "ok"})
        self.assertEqual(self.client.get("/readyz").status_code, 200)
        metadata = self.client.get("/.well-known/oauth-protected-resource/mcp")
        self.assertEqual(metadata.status_code, 200)
        self.assertEqual(metadata.json()["resource"], self.settings.resource_url)
        self.assertEqual(metadata.json()["authorization_servers"], [self.settings.auth_issuer])
        for path in ("/v1/settings", "/v1/points", "/v1/points/1", "/v1/scenes", "/v1/review-queue"):
            with self.subTest(path=path):
                result = self.client.get(path)
                self.assertEqual(result.status_code, 401)
                self.assertIn("resource_metadata=", result.headers["www-authenticate"])
        self.assertEqual(self.client.post("/v1/captures", json={}).status_code, 401)
        self.assertEqual(self.client.post("/mcp", json={}).status_code, 401)

    def test_real_jwt_rejects_bad_signature_issuer_audience_expiry_subject_and_scope(self):
        other_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        bad_signature = jwt.encode({"iss": self.settings.auth_issuer, "sub": "alice", "aud": self.settings.auth_audience,
                                    "exp": int(time.time()) + 300}, other_key, algorithm="RS256", headers={"kid": "test-key"})
        tokens = [bad_signature, self.token(iss="https://attacker.example/"), self.token(aud="another-api"),
                  self.token(exp=int(time.time()) - 60), self.token(sub=""), self.token(exp="9999999999"),
                  self.token(exp=True), self.token(exp=float("inf")), self.token(exp=None)]
        for token in tokens:
            with self.subTest(token_type=tokens.index(token)):
                result = self.client.get("/v1/points", headers={"Authorization": "Bearer " + token})
                self.assertEqual(result.status_code, 401)
        missing_scope = self.client.get("/v1/points", headers=self.headers(scope="memory:read"))
        self.assertEqual(missing_scope.status_code, 403)
        unsigned = jwt.encode({"sub": "alice"}, key="", algorithm="none", headers={"kid": "test-key"})
        symmetric = jwt.encode({"sub": "alice"}, key="not-a-trusted-signing-key-32-chars", algorithm="HS256", headers={"kid": "test-key"})
        for token in (unsigned, symmetric):
            self.assertIsNone(asyncio.run(self.verifier.verify_token(token)))

    def test_required_claims_and_jwks_outage_fail_closed(self):
        payload = jwt.decode(self.token(), self.private.public_key(), algorithms=["RS256"],
                             audience=self.settings.auth_audience, issuer=self.settings.auth_issuer)
        for name in ("iss", "sub", "aud", "exp"):
            incomplete = {key: value for key, value in payload.items() if key != name}
            token = jwt.encode(incomplete, self.private, algorithm="RS256", headers={"kid": "test-key"})
            self.assertIsNone(asyncio.run(self.verifier.verify_token(token)), name)

        class UnavailableJWKS:
            def get_signing_key_from_jwt(self, token):
                raise jwt.PyJWKClientConnectionError("Provider unavailable")

        verifier = JWTVerifier(self.settings, jwks_client=UnavailableJWKS())
        self.assertIsNone(asyncio.run(verifier.verify_token(self.token())))

    def test_rest_request_size_and_duplicate_queries_are_bounded(self):
        result = self.client.post("/v1/captures", headers={**self.headers(), "Content-Type": "application/json"},
                                  content=b'{"oversized":"' + b"x" * (1024 * 1024) + b'"}')
        self.assertEqual(result.status_code, 413)
        result = self.client.get("/v1/points?language=en&language=fr", headers=self.headers())
        self.assertEqual(result.status_code, 422)

    def test_rest_capture_retry_edit_revision_and_cross_user_isolation(self):
        saved = self.capture().json()
        self.assertEqual(saved["results"][0]["status"], "added")
        point_id = saved["results"][0]["id"]
        replay = self.capture().json()
        self.assertTrue(replay["replayed"])
        alice = self.client.get("/v1/points", headers=self.headers()).json()
        self.assertEqual(len(alice["records"]), 1)
        self.assertEqual(alice["records"][0]["encounter_count"], 1)
        self.assertEqual(self.client.get("/v1/points", headers=self.headers("bob")).json()["records"], [])
        for method, body in (("GET", None), ("PATCH", {"patch": {"note": "stolen"}}), ("DELETE", None)):
            result = self.client.request(method, f"/v1/points/{point_id}", headers=self.headers("bob"), json=body)
            self.assertEqual(result.status_code, 404)
        before = self.client.get(f"/v1/points/{point_id}", headers=self.headers()).json()["record"]
        update = self.client.patch(f"/v1/points/{point_id}", headers=self.headers(), json={
            "patch": {"note": "My rinse note", "scenes": ["Daily routine", "Cleaning & hygiene"]},
            "expected_revision": before["revision"],
        })
        self.assertEqual(update.status_code, 200)
        stale = self.client.patch(f"/v1/points/{point_id}", headers=self.headers(), json={
            "patch": {"note": "stale"}, "expected_revision": before["revision"],
        })
        self.assertEqual(stale.status_code, 409)
        bob = self.capture("bob").json()
        self.assertEqual(bob["results"][0]["status"], "added")
        self.assertNotEqual(bob["results"][0]["id"], point_id)
        self.assertEqual(self.client.get("/v1/settings", headers=self.headers()).status_code, 200)
        self.client.patch("/v1/settings", headers=self.headers(), json={"enabled": False})
        self.assertTrue(self.client.get("/v1/settings", headers=self.headers("bob")).json()["enabled"])

    def test_save_count_endpoint_is_read_only_scoped_and_rejects_its_own_bounds(self):
        identifier = self.capture(request_id="count-route-first").json()["results"][0]["id"]
        self.capture(request_id="count-route-other", point=dict(POINT, title="other count fixture"))
        self.capture(request_id="count-route-repeat")
        self.client.patch(f"/v1/points/{identifier}", headers=self.headers(), json={"patch": {"favorite": True}})
        self.client.post(f"/v1/points/{identifier}/view", headers=self.headers())
        path = "/v1/points/save-counts"
        before = self.client.get(f"/v1/points/{identifier}", headers=self.headers()).json()["record"]
        self.assertEqual(self.client.get(path).status_code, 401)
        all_counts = self.client.get(path, headers=self.headers())
        self.assertEqual(all_counts.status_code, 200)
        self.assertEqual(all_counts.json(), {"total": 2, "once": 1, "repeated": 1})
        scoped = self.client.get(path, headers=self.headers(), params={"favorite": "true", "viewed": "true", "language": "en"})
        self.assertEqual(scoped.json(), {"total": 1, "once": 0, "repeated": 1})
        self.assertEqual(self.client.get(path, headers=self.headers("bob")).json(), {"total": 0, "once": 0, "repeated": 0})
        for invalid in ({"min_encounters": 2}, {"max_encounters": 2}, {"limit": 1}, {"offset": 0}, {"cursor": "opaque"},
                        {"viewed": "yes"}, {"start_at": "2026-11-20T00:00:00-05:00"}):
            self.assertEqual(self.client.get(path, headers=self.headers(), params=invalid).status_code, 422)
        self.assertEqual(self.client.get(f"/v1/points/{identifier}", headers=self.headers()).json()["record"], before)
        tool_names = {tool["name"] for tool in self.rpc().json()["result"]["tools"]}
        self.assertNotIn("save_counts", tool_names)

    def test_first_view_requires_write_scope_and_empty_body_without_changing_learning(self):
        timestamp = datetime(2026, 11, 20, 12, tzinfo=timezone.utc)
        with patch("cloud.repository.instant", return_value=timestamp):
            identifier = self.capture(request_id="view-route-first").json()["results"][0]["id"]
        with patch("cloud.repository.instant", return_value=timestamp + timedelta(microseconds=1)):
            other = self.capture(request_id="view-route-other", point=dict(POINT, title="other view fixture")).json()["results"][0]["id"]
        path = f"/v1/points/{identifier}/view"
        before = self.client.get(f"/v1/points/{identifier}", headers=self.headers()).json()["record"]
        self.assertEqual(self.client.post(path).status_code, 401)
        self.assertEqual(self.client.post(path, headers=self.headers(scope="memory:read")).status_code, 403)
        self.assertEqual(self.client.post(path, headers=self.headers("bob")).status_code, 404)
        self.assertEqual(self.client.post(path, headers=self.headers(), json={}).status_code, 422)
        self.assertEqual(self.client.post(path, headers=self.headers(), json={"viewed_at": "2026-01-01T00:00:00Z"}).status_code, 422)
        for _ in range(2):
            result = self.client.post(path, headers=self.headers())
            self.assertEqual(result.status_code, 200)
            self.assertEqual(result.json(), {"status": "recorded", "record_id": identifier, "viewed": True})
        self.assertEqual(self.client.get(f"/v1/points/{identifier}", headers=self.headers()).json()["record"], before)
        filtered = self.client.get("/v1/points", headers=self.headers(), params={"viewed": "true", "min_encounters": 1,
            "max_encounters": 1, "date_field": "created_at", "start_at": "2026-11-20T12:00:00Z", "end_at": "2026-11-20T12:00:00.000001Z"})
        self.assertEqual(filtered.status_code, 200)
        self.assertEqual([r["id"] for r in filtered.json()["records"]], [identifier])
        unviewed = self.client.get("/v1/points", headers=self.headers(), params={"viewed": "false"}).json()
        self.assertEqual([r["id"] for r in unviewed["records"]], [other])
        for invalid in ({"viewed": "yes"}, {"min_encounters": 0}, {"min_encounters": 2, "max_encounters": 1},
                        {"date_field": "viewed_at"}, {"start_at": "2026-11-20T12:00:00-05:00"}):
            self.assertEqual(self.client.get("/v1/points", headers=self.headers(), params=invalid).status_code, 422)
        read_settings = replace(self.settings, required_scopes=("memory:read",))
        read_verifier = JWTVerifier(read_settings, jwks_client=OfflineJWKS([self.public_jwk]))
        with TestClient(create_app(read_settings, self.factory, verifier=read_verifier), base_url=self.settings.public_url,
                        raise_server_exceptions=False) as client:
            self.assertEqual(client.get("/v1/points", headers=self.headers(scope="memory:read")).status_code, 200)
            self.assertEqual(client.post(path, headers=self.headers(scope="memory:read")).status_code, 403)

    def test_saved_filter_selects_favorites_without_becoming_a_mastery_status(self):
        identifier = self.capture(request_id="saved-filter-first").json()["results"][0]["id"]
        other = self.capture(request_id="saved-filter-other", point=dict(POINT, title="other fixture")).json()["results"][0]["id"]
        response = self.client.patch(f"/v1/points/{identifier}", headers=self.headers(),
                                     json={"patch": {"favorite": True, "status": "mastered"}})
        self.assertEqual(response.status_code, 200)
        for value in ("true", "1"):
            saved = self.client.get("/v1/points", headers=self.headers(), params={"favorite": value})
            self.assertEqual(saved.status_code, 200)
            self.assertEqual([r["id"] for r in saved.json()["records"]], [identifier])
            self.assertEqual(saved.json()["records"][0]["status"], "mastered")
        unsaved = self.client.get("/v1/points", headers=self.headers(), params={"favorite": "false"})
        self.assertEqual([r["id"] for r in unsaved.json()["records"]], [other])
        self.assertEqual(self.client.get("/v1/points", headers=self.headers(), params={"favorite": "saved"}).status_code, 422)
        self.assertEqual(self.client.get("/v1/points", headers=self.headers(), params={"status": "saved"}).status_code, 422)
        result = self.rpc(method="tools/call", params={"name": "find_points", "arguments": {"favorite": "true"}})
        self.assertTrue(result.json()["result"]["isError"])

    def test_scenes_type_filters_reviews_and_no_client_selected_tenant(self):
        point_id = self.capture().json()["results"][0]["id"]
        scenes = self.client.get("/v1/scenes", headers=self.headers()).json()["scenes"]
        self.assertEqual(scenes[0]["name"], "Cleaning & hygiene")
        self.assertEqual(self.client.get("/v1/scenes", headers=self.headers("bob")).json()["scenes"], [])
        expression = dict(POINT, title="rinse off", kind="expression", sense_key="remove-with-water")
        self.capture(request_id="capture-expression", point=expression)
        filtered = self.client.get("/v1/points", headers=self.headers(), params={"scene": "Cleaning & hygiene", "kind": "word"})
        self.assertEqual([point["id"] for point in filtered.json()["records"]], [point_id])
        review = {"record_id": point_id, "request_id": "review-attempt", "review": {"result": "correct", "prompt": "What does rinse mean?", "answer": "冲洗"}}
        self.assertEqual(self.client.post("/v1/reviews", headers=self.headers("bob"), json=review).status_code, 404)
        self.assertEqual(self.client.post("/v1/reviews", headers=self.headers(), json=review).status_code, 200)
        self.assertTrue(self.client.post("/v1/reviews", headers=self.headers(), json=review).json()["replayed"])
        self.assertEqual(self.client.get("/v1/points", headers=self.headers(), params={"user_id": "bob"}).status_code, 422)
        self.assertEqual(self.client.patch("/v1/settings", headers=self.headers(), json={"user_id": "bob"}).status_code, 422)
        self.assertEqual(self.client.get("/v1/points", headers=self.headers(), params={"limit": 999}).status_code, 422)

    def test_mcp_initialize_and_core_tools_share_the_rest_database_with_isolation(self):
        initialized = self.rpc(method="initialize", params={
            "protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "offline-test", "version": "1"},
        })
        self.assertEqual(initialized.status_code, 200)
        self.assertIn("result", initialized.json())
        tool_response = self.rpc().json()
        names = {tool["name"] for tool in tool_response["result"]["tools"]}
        self.assertTrue({"save_points", "find_points", "list_scenes", "get_settings", "record_review"} <= names)
        self.assertFalse({"open_memory_page", "start_study", "export_points", "play_speech"} & names)
        saved = self.rpc(method="tools/call", params={"name": "save_points", "arguments": {"request_id": "mcp-capture", "items": [POINT]}})
        self.assertEqual(saved.status_code, 200)
        self.assertFalse(saved.json()["result"].get("isError", False))
        self.assertEqual(len(self.client.get("/v1/points", headers=self.headers()).json()["records"]), 1)
        found = self.rpc("bob", method="tools/call", params={"name": "find_points", "arguments": {}}).json()["result"]
        self.assertEqual(found["structuredContent"]["records"], [])
        expired = self.client.post("/mcp", headers={**self.headers(exp=int(time.time()) - 30), "Accept": "application/json, text/event-stream"}, json={})
        self.assertEqual(expired.status_code, 401)

    def test_configuration_fails_closed_and_readyz_reports_database_failure(self):
        with self.assertRaises(ValueError):
            CloudSettings.from_env({})
        env = {"DATABASE_URL": "postgresql://user:secret@db/memory", "PUBLIC_URL": "http://localhost:8080",
               "AUTH_ISSUER": "https://issuer.example/", "AUTH_AUDIENCE": "memory", "AUTH_JWKS_URL": "https://issuer.example/jwks"}
        with self.assertRaises(ValueError):
            CloudSettings.from_env(env)
        env["CLOUD_ALLOW_INSECURE_LOCAL"] = "true"
        self.assertEqual(CloudSettings.from_env(env).port, 8080)
        env["PUBLIC_URL"] = "http://untrusted.example"
        with self.assertRaises(ValueError):
            CloudSettings.from_env(env)
        app = create_app(self.settings, self.factory, verifier=self.verifier, readiness=lambda: False)
        with TestClient(app, base_url=self.settings.public_url) as client:
            self.assertEqual(client.get("/healthz").status_code, 200)
            self.assertEqual(client.get("/readyz").status_code, 503)

    def test_readiness_rejects_empty_and_stale_schema(self):
        from cloud.database import SCHEMA_REVISION

        app = create_app(self.settings, self.factory, verifier=self.verifier,
                         readiness=lambda: database_readiness(self.engine))
        with TestClient(app, base_url=self.settings.public_url) as client:
            self.assertEqual(client.get("/readyz").status_code, 503)
            with self.engine.begin() as connection:
                connection.execute(text("CREATE TABLE alembic_version (version_num VARCHAR(64) PRIMARY KEY)"))
                connection.execute(text("INSERT INTO alembic_version VALUES ('stale_schema')"))
            self.assertEqual(client.get("/readyz").status_code, 503)
            with self.engine.begin() as connection:
                connection.execute(text("UPDATE alembic_version SET version_num = :revision"), {"revision": SCHEMA_REVISION})
            self.assertEqual(client.get("/readyz").status_code, 200)

    def test_database_errors_are_handled_without_leaking_notes_tokens_or_parameters(self):
        sensitive = "private-note-and-database-password-must-never-be-logged"

        class BrokenRepository:
            def query(self, **arguments):
                raise RuntimeError(sensitive)

        app = create_app(self.settings, lambda principal: BrokenRepository(), verifier=self.verifier, readiness=lambda: True)
        with TestClient(app, base_url=self.settings.public_url, raise_server_exceptions=True) as client:
            with self.assertLogs("cloud.app", level="ERROR") as captured:
                result = client.get("/v1/points", headers=self.headers())
            self.assertEqual(result.status_code, 503)
            self.assertEqual(result.json(), {"error": "unavailable"})
            self.assertNotIn(sensitive, "\n".join(captured.output) + result.text)
            with self.assertLogs("cloud.mcp", level="ERROR") as captured:
                result = client.post("/mcp", headers={**self.headers(), "Accept": "application/json, text/event-stream"}, json={
                    "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "find_points", "arguments": {}},
                })
            self.assertEqual(result.status_code, 200)
            self.assertEqual(result.json()["result"]["structuredContent"], {"status": "failed", "error": "unavailable"})
            self.assertNotIn(sensitive, "\n".join(captured.output) + result.text)


if __name__ == "__main__":
    unittest.main()
