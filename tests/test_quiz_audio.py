"""Quiz audio remains bound to the authorized question snapshot and account."""

import base64
from concurrent.futures import ThreadPoolExecutor
import threading
import unittest

import httpx
from pydantic import ValidationError

from cloud_audio import audio_response
from desktop_account import AccountError
from desktop_store import RoutingStore
from mcp_app import AppTransport
from test_quiz_bridge import QUESTION, SESSION
import test_cloud_audio as audio_fixtures


BINDING = {"quiz_session_id": SESSION, "quiz_question_id": QUESTION}
PAYLOAD = {"record_id": 900, "expected_epoch": 7, **BINDING}
BOUND_PATH = f"/v1/quiz/sessions/{SESSION}/questions/{QUESTION}/audio"


class QuizAudioAccount(audio_fixtures.AudioAccount):
    def request_audio(self, record_id, *, expected_epoch=None, **context):
        self.calls.append((record_id, expected_epoch, context))
        if self.after_call:
            self.after_call()
        return self.result


class QuizAudioBridgeTests(unittest.TestCase):
    def setUp(self):
        self.account = QuizAudioAccount()
        self.store = RoutingStore(audio_fixtures.ForbiddenLocal(), self.account)

    def test_native_audio_passes_question_binding_and_preserves_binary_without_export_receipts(self):
        bridge = AppTransport(self.store)
        response = bridge.request("audio", PAYLOAD)
        self.assertEqual(response["status"], 200)
        self.assertEqual(base64.b64decode(response["audio"]["blob"], validate=True), audio_fixtures.AUDIO)
        self.assertEqual(response["audio"]["mime_type"], "audio/wav")
        self.assertEqual(self.account.calls, [(900, 7, BINDING)])
        self.assertEqual(bridge.pending_exports, {})

    def test_question_binding_requires_both_strict_identifiers_before_any_audio_request(self):
        for context in ({"quiz_session_id": SESSION}, {"quiz_question_id": QUESTION},
                        {**BINDING, "quiz_session_id": "../points/900"},
                        {**BINDING, "quiz_question_id": QUESTION + "?tenant=other"},
                        {**BINDING, "quiz_question_id": 900}, {**BINDING, "quiz_session_id": True}):
            with self.subTest(context=context), self.assertRaises(ValidationError):
                audio_response(self.store, {"record_id": 900, "expected_epoch": 7, **context})
            with self.subTest(direct=context), self.assertRaises(ValidationError):
                self.store.audio(900, **context)
        self.assertEqual(self.account.calls, [])

    def test_account_change_drops_quiz_audio_and_missing_epoch_never_reaches_provider(self):
        bridge = AppTransport(self.store)
        for payload, code in (({key: value for key, value in PAYLOAD.items() if key != "expected_epoch"}, "connection_epoch_required"),
                              ({**PAYLOAD, "expected_epoch": 6}, "account_changed")):
            self.assertEqual(bridge.request("audio", payload), {"status": 409, "data": {"error": code}})
        self.assertEqual(self.account.calls, [])
        self.account.after_call = lambda: setattr(self.account, "epoch", 8)
        self.assertEqual(bridge.request("audio", PAYLOAD), {"status": 409, "data": {"error": "account_changed"}})


class QuizAudioHttpTests(unittest.TestCase):
    def setUp(self):
        # Reuse the isolated OAuth and byte-stream fixture, never a real account.
        audio_fixtures.AccountAudioHttpTests.setUp(self)

    def test_quiz_audio_uses_exact_question_get_without_point_text_or_query_parameters(self):
        response = self.manager.request_audio(900, expected_epoch=self.epoch, **BINDING)
        self.assertEqual(response, {"status": "ok", "audio": audio_fixtures.AUDIO, "mime_type": "audio/wav"})
        request = self.cloud.audio_requests[-1]
        self.assertEqual(str(request.url), audio_fixtures.account.API_ORIGIN + BOUND_PATH)
        self.assertEqual((request.method, request.content, str(request.url.query, "ascii")), ("GET", b"", ""))
        self.assertTrue(request.headers["Authorization"].startswith("Bearer "))
        self.assertNotIn("cookie", request.headers)
        self.assertEqual(self.cloud.unexpected_urls, [])

    def test_invalid_binding_and_missing_epoch_are_rejected_before_network(self):
        for context in ({"quiz_session_id": SESSION}, {"quiz_question_id": QUESTION},
                        {**BINDING, "quiz_session_id": "/v1/points/900/audio"},
                        {**BINDING, "quiz_question_id": "https://untrusted.example/audio"}):
            with self.subTest(context=context), self.assertRaises(AccountError):
                self.manager.request_audio(900, expected_epoch=self.epoch, **context)
        with self.assertRaises(AccountError) as raised:
            self.manager.request_audio(900, **BINDING)
        self.assertEqual(raised.exception.code, "connection_epoch_required")
        self.assertEqual(self.cloud.audio_requests, [])

    def test_changed_question_failure_never_becomes_playable_audio_or_a_point_audio_fallback(self):
        self.cloud.respond = lambda request: httpx.Response(409, json={"status": "failed", "error": "quiz_source_changed"})
        self.assertEqual(self.manager.request_audio(900, expected_epoch=self.epoch, **BINDING),
                         {"status": "failed", "error": "speech_unavailable"})
        self.assertEqual([request.url.path for request in self.cloud.audio_requests], [BOUND_PATH])

    def test_streamed_quiz_audio_is_discarded_after_account_change(self):
        entered, release = threading.Event(), threading.Event()
        stream = audio_fixtures.ChunkStream([audio_fixtures.AUDIO], entered=entered, release=release)
        self.cloud.respond = lambda request: httpx.Response(200, headers={"Content-Type": "audio/wav"}, stream=stream)
        with ThreadPoolExecutor(max_workers=1) as workers:
            pending = workers.submit(self.manager.request_audio, 900, expected_epoch=self.epoch, **BINDING)
            try:
                self.assertTrue(entered.wait(3))
                with self.manager.state.locked() as state:
                    state["epoch"] += 1
                    state["state"] = "signed_out"
            finally:
                release.set()
            with self.assertRaises(AccountError) as raised:
                pending.result(timeout=5)
        self.assertEqual(raised.exception.code, "account_changed")
        self.assertTrue(stream.closed)
        self.assertEqual([request.url.path for request in self.cloud.audio_requests], [BOUND_PATH])


if __name__ == "__main__":
    unittest.main()
