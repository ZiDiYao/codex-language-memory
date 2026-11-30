"""Quiz native bridge contracts; all account and HTTP data are disposable fixtures."""

import asyncio
from contextlib import asynccontextmanager
import copy
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import AsyncMock, Mock, patch

import httpx
from pydantic import ValidationError

from dashboard_actions import dispatch
from desktop_account import AccountError, AccountManager, API_ORIGIN
from desktop_store import CloudAccountUnavailable, CloudFeatureUnavailable, RoutingStore
from mcp_app import AppTransport
from quiz_models import QuizAbandon, QuizAnswer, QuizNext, QuizPreview, QuizRead, QuizStart


SESSION = "e711b9b8-9226-4c58-9443-80642cdf95ad"
QUESTION = "2cfed98e-ad4b-4b99-bd31-82c4466d83a1"
REQUEST = "7fb53ef4-7cd2-4c96-80e7-e1d7163f6422"
SETUP = {"scope": {"language": "en", "favorite": True, "date_field": "created_at",
                   "start_at": "2026-11-01T00:00:00Z", "end_at": "2026-11-29T00:00:00Z"},
         "mode": "combined", "modes": ["image", "meaning"], "count": 10}
ANSWER = {"session_id": SESSION, "question_id": QUESTION, "answer": "  actual learner answer  ", "request_id": REQUEST}
UNKNOWN = {"session_id": SESSION, "question_id": QUESTION, "answer_kind": "unknown", "request_id": REQUEST}
NEXT = {"session_id": SESSION, "question_id": QUESTION, "request_id": REQUEST}
REQUESTS = {"preview": SETUP, "start": {**SETUP, "request_id": REQUEST}, "read": {"session_id": SESSION},
            "answer": ANSWER, "next": NEXT, "abandon": {"session_id": SESSION}}
REST = {"preview": ("POST", "/v1/quiz/preview"), "start": ("POST", "/v1/quiz/sessions"),
        "read": ("GET", f"/v1/quiz/sessions/{SESSION}"),
        "answer": ("POST", f"/v1/quiz/sessions/{SESSION}/answers"),
        "next": ("POST", f"/v1/quiz/sessions/{SESSION}/next"),
        "abandon": ("POST", f"/v1/quiz/sessions/{SESSION}/abandon")}


class ForbiddenLocal:
    def __getattr__(self, name):
        raise AssertionError("Quiz must never access SQLite or local study methods")


class QuizAccount:
    def __init__(self):
        self.mode, self.state, self.epoch = "cloud", "connected", 7
        self.calls = []
        self.after_call = None

    def status(self):
        return {"mode": self.mode, "state": self.state, "epoch": self.epoch}

    def request_api(self, method, path, params=None, json=None, *, expected_epoch=None):
        if expected_epoch != self.epoch:
            raise AccountError("account_changed")
        self.calls.append((method, path, copy.deepcopy(json), expected_epoch))
        if self.after_call:
            self.after_call()
        return {"status": "active", "id": SESSION, "replayed": len(self.calls) > 1}


class QuizModelTests(unittest.TestCase):
    def test_defaults_combined_selection_and_exact_answer_are_preserved(self):
        self.assertEqual(QuizPreview.model_validate({}).model_dump(exclude_none=True), {
            "scope": {"date_field": "created_at"}, "mode": "random", "count": 10})
        self.assertEqual(QuizAnswer.model_validate(ANSWER).answer, ANSWER["answer"])
        self.assertEqual(QuizRead(session_id=SESSION.upper()).session_id, SESSION)
        self.assertEqual(QuizPreview.model_validate(SETUP).modes, ["image", "meaning"])

    def test_setup_rejects_unknown_scope_fields_types_ranges_and_invalid_modes(self):
        for patch_value in ({"count": True}, {"count": 0}, {"count": 51}, {"count": "10"},
                            {"mode": "unknown"}, {"modes": []}, {"modes": ["image", "image"]},
                            {"mode": "combined", "modes": ["image"]}, {"scope": {"favorite": "true"}},
                            {"scope": {"date_field": "last_seen_at"}}, {"scope": {"record_ids": [1]}},
                            {"scope": {"start_at": "2026-11-29T00:00:00Z", "end_at": "2026-11-01T00:00:00Z"}},
                            {"scope": {"start_at": "2026-11-01T00:00:00"}}, {"unknown": True}):
            with self.subTest(value=patch_value), self.assertRaises(ValidationError):
                QuizPreview.model_validate({**SETUP, **patch_value})
        with self.assertRaises(ValidationError):
            QuizStart.model_validate(SETUP)

    def test_missed_review_and_record_types_compose_without_changing_legacy_defaults(self):
        scope = {**SETUP["scope"], "review": "missed", "kinds": ["expression", "word"]}
        selection = {**SETUP, "scope": scope}
        self.assertEqual(QuizPreview.model_validate(selection).model_dump(mode="json", exclude_none=True), selection)
        self.assertEqual(QuizStart.model_validate({**selection, "request_id": REQUEST}).scope.kinds,
                         ["expression", "word"])
        for key in ("review", "kinds"):
            self.assertNotIn(key, QuizPreview.model_validate(SETUP).model_dump(exclude_none=True)["scope"])
        for scope_patch in ({"review": None}, {"review": "correct"}, {"review": True},
                            {"kinds": None}, {"kinds": []}, {"kinds": ["word", "word"]},
                            {"kinds": ["grammar"]}, {"kinds": "expression"},
                            {"kinds": ["word", "expression", "word"]}):
            with self.subTest(scope=scope_patch), self.assertRaises(ValidationError):
                QuizPreview.model_validate({**SETUP, "scope": {**SETUP["scope"], **scope_patch}})

    def test_context_difficulty_is_bounded_and_does_not_change_legacy_setup(self):
        self.assertNotIn("difficulty", QuizPreview.model_validate(SETUP).model_dump(exclude_none=True))
        for difficulty in (1, 2, 3, 4):
            body = {**SETUP, "difficulty": difficulty}
            self.assertEqual(QuizPreview.model_validate(body).model_dump(mode="json", exclude_none=True), body)
            self.assertEqual(QuizStart.model_validate({**body, "request_id": REQUEST}).difficulty, difficulty)
        for difficulty in (None, True, False, 0, 5, 1.5, "2", [2]):
            with self.subTest(difficulty=difficulty), self.assertRaises(ValidationError):
                QuizPreview.model_validate({**SETUP, "difficulty": difficulty})

    def test_ids_and_answer_limits_cannot_accept_paths_or_non_text_values(self):
        for invalid in ("../settings", SESSION + "?tenant=another", "not-a-uuid",
                        "11111111-1111-0111-1111-111111111111", 9, None):
            with self.subTest(invalid=invalid), self.assertRaises(ValidationError):
                QuizRead(session_id=invalid)
        for answer in ("", "a" * 501, 7, "bad\x00text", "\ud800"):
            with self.subTest(answer=repr(answer)), self.assertRaises(ValidationError):
                QuizAnswer.model_validate({**ANSWER, "answer": answer})
        self.assertEqual(len(QuizAnswer.model_validate({**ANSWER, "answer": "字" * 500}).answer), 500)

    def test_unknown_is_an_explicit_response_without_invented_answer_text(self):
        unknown = QuizAnswer.model_validate(UNKNOWN)
        self.assertEqual(unknown.model_dump(exclude_none=True), UNKNOWN)
        self.assertIsNone(unknown.answer)
        self.assertEqual(QuizAnswer.model_validate(ANSWER).model_dump(exclude_none=True), ANSWER)
        for patch_value in ({"answer": "a guess"}, {"answer": ""}, {"answer": None},
                            {"answer_kind": "typed"}, {"answer_kind": None}, {"answer_kind": "incorrect"}):
            with self.subTest(value=patch_value), self.assertRaises(ValidationError):
                QuizAnswer.model_validate({**UNKNOWN, **patch_value})

    def test_abandon_is_bound_only_to_a_session_and_cannot_carry_answer_or_account_fields(self):
        self.assertEqual(QuizAbandon(session_id=SESSION).model_dump(), {"session_id": SESSION})
        for extra in ({"answer": "guess"}, {"question_id": QUESTION}, {"tenant_id": "other"}, {"request_id": REQUEST}):
            with self.subTest(extra=extra), self.assertRaises(ValidationError):
                QuizAbandon.model_validate({"session_id": SESSION, **extra})


class QuizRoutingTests(unittest.TestCase):
    def fixture(self, *, mode="cloud", state="connected"):
        account = QuizAccount()
        account.mode, account.state = mode, state
        migration = Mock()
        migration.ensure.side_effect = AssertionError("Quiz must not trigger legacy import")
        return account, RoutingStore(ForbiddenLocal(), account, cloud_only=False, migration=migration), migration

    def test_all_actions_use_fixed_rest_paths_and_epoch_without_migration_or_sqlite(self):
        account, store, migration = self.fixture()
        original = copy.deepcopy(REQUESTS)
        for operation, arguments in REQUESTS.items():
            result = dispatch(store, {"action": "quiz/" + operation, "arguments": arguments, "expected_epoch": 7})
            self.assertEqual(result["id"], SESSION)
            method, path, body, epoch = account.calls[-1]
            self.assertEqual((method, path, epoch), (*REST[operation], 7))
            if operation == "read":
                self.assertIsNone(body)
            else:
                self.assertNotIn("session_id", body)
                for key in ("question_id", "request_id", "answer"):
                    if key in arguments:
                        self.assertEqual(body[key], arguments[key])
        self.assertEqual(REQUESTS, original)
        migration.ensure.assert_not_called()

    def test_missing_stale_and_changed_epochs_never_return_other_account_data(self):
        for expected in (None, 6):
            account, store, _ = self.fixture()
            for operation, arguments in REQUESTS.items():
                with self.subTest(operation=operation, epoch=expected), self.assertRaises(CloudAccountUnavailable):
                    dispatch(store, {"action": "quiz/" + operation, "arguments": arguments, "expected_epoch": expected})
            self.assertEqual(account.calls, [])
        for operation, arguments in REQUESTS.items():
            account, store, _ = self.fixture()
            account.after_call = lambda: setattr(account, "epoch", 8)
            with self.subTest(operation=operation), self.assertRaises(CloudAccountUnavailable) as raised:
                dispatch(store, {"action": "quiz/" + operation, "arguments": arguments, "expected_epoch": 7})
            self.assertEqual(raised.exception.code, "account_changed")

    def test_missed_expression_scope_reaches_cloud_unchanged_with_no_local_review_write(self):
        account, store, migration = self.fixture()
        transport = AppTransport(store)
        scope = {**SETUP["scope"], "review": "missed", "kinds": ["expression"]}
        for operation in ("preview", "start"):
            arguments = {**REQUESTS[operation], "scope": scope}
            result = transport.request("api", {"action": "quiz/" + operation,
                                       "arguments": arguments, "expected_epoch": 7})
            self.assertEqual(result["status"], 200)
            self.assertEqual(account.calls[-1], (REST[operation][0], REST[operation][1], arguments, 7))
        migration.ensure.assert_not_called()

    def test_context_difficulty_reaches_cloud_without_an_extra_review_or_record_write(self):
        account, store, migration = self.fixture()
        transport = AppTransport(store)
        for operation in ("preview", "start"):
            arguments = {**REQUESTS[operation], "difficulty": 3}
            response = transport.request("api", {"action": "quiz/" + operation,
                                         "arguments": arguments, "expected_epoch": 7})
            self.assertEqual(response["status"], 200)
            self.assertEqual(account.calls[-1], (*REST[operation], arguments, 7))
        self.assertEqual(len(account.calls), 2)
        migration.ensure.assert_not_called()

    def test_local_and_disconnected_calls_have_no_fallback(self):
        for mode, state, error in (("local", "connected", CloudFeatureUnavailable),
                                   ("cloud", "signed_out", CloudAccountUnavailable),
                                   ("cloud", "connecting", CloudAccountUnavailable),
                                   ("cloud", "error", CloudAccountUnavailable)):
            account, store, _ = self.fixture(mode=mode, state=state)
            for operation, arguments in REQUESTS.items():
                with self.subTest(mode=mode, state=state, operation=operation), self.assertRaises(error):
                    store.quiz(operation, arguments)
            self.assertEqual(account.calls, [])

    def test_retries_preserve_idempotency_keys_and_do_not_invent_review_writes(self):
        account, store, _ = self.fixture()
        for operation in ("start", "answer", "next", "abandon"):
            with store.expect_epoch(7, require_cloud=True):
                store.quiz(operation, REQUESTS[operation])
                store.quiz(operation, REQUESTS[operation])
            self.assertEqual(account.calls[-1], account.calls[-2])
        with self.assertRaises(ValueError):
            store.quiz("delete", {})

    def test_native_unknown_submission_preserves_kind_request_id_and_account_boundary(self):
        account, store, _ = self.fixture()
        transport = AppTransport(store)
        for _ in range(2):
            result = transport.request("api", {"action": "quiz/answer", "arguments": UNKNOWN, "expected_epoch": 7})
            self.assertEqual(result["status"], 200)
        self.assertEqual(account.calls[-1], account.calls[-2])
        self.assertEqual(account.calls[-1], ("POST", REST["answer"][1],
                         {key: value for key, value in UNKNOWN.items() if key != "session_id"}, 7))
        calls = len(account.calls)
        rejected = transport.request("api", {"action": "quiz/answer", "arguments": UNKNOWN, "expected_epoch": 6})
        self.assertEqual(rejected["status"], 409)
        self.assertEqual(len(account.calls), calls)

    def test_native_app_generic_api_dispatch_supports_quiz_without_a_new_mcp_tool(self):
        account, store, _ = self.fixture()
        transport = AppTransport(store)
        response = transport.request("api", {"action": "quiz/start", "arguments": REQUESTS["start"], "expected_epoch": 7})
        self.assertEqual(response["status"], 200)
        self.assertEqual(response["data"]["id"], SESSION)
        calls = len(account.calls)
        missing = transport.request("api", {"action": "quiz/read", "arguments": REQUESTS["read"]})
        self.assertEqual(missing, {"status": 409, "data": {"error": "connection_epoch_required"}})
        self.assertEqual(len(account.calls), calls)

    def test_native_bridge_preserves_fresh_answer_signal_for_success_sound(self):
        account, store, _ = self.fixture()
        transport = AppTransport(store)
        for newly_accepted in (True, False):
            data = {"session": {"id": SESSION, "phase": "feedback", "feedback": {"correct": True}},
                    "newly_accepted": newly_accepted}
            account.request_api = Mock(return_value=data)
            response = transport.request("api", {"action": "quiz/answer", "arguments": ANSWER, "expected_epoch": 7})
            self.assertEqual(response["status"], 200)
            self.assertEqual(response["data"], data)


class QuizRestBoundaryTests(unittest.TestCase):
    def test_missed_scope_is_validated_at_fixed_rest_boundary(self):
        manager = AccountManager.__new__(AccountManager)
        manager._call = Mock(return_value={"eligible_count": 1})
        body = {**SETUP, "scope": {**SETUP["scope"], "review": "missed", "kinds": ["expression"]}}
        manager.request_api("POST", "/v1/quiz/preview", json=body, expected_epoch=7)
        self.assertEqual(manager._call.call_args.kwargs["body"], body)
        manager._call.reset_mock()
        with self.assertRaises(ValueError):
            manager.request_api("POST", "/v1/quiz/preview", json={**body, "scope": {"review": None}}, expected_epoch=7)
        manager._call.assert_not_called()

    def test_unknown_rest_body_does_not_gain_a_null_or_typed_answer(self):
        manager = AccountManager.__new__(AccountManager)
        manager._call = Mock(return_value={"status": "active", "id": SESSION})
        body = {key: value for key, value in UNKNOWN.items() if key != "session_id"}
        manager.request_api("POST", REST["answer"][1], json=body, expected_epoch=7)
        self.assertEqual(manager._call.call_args.kwargs["body"], body)
        for bad in ({**body, "answer": "guess"}, {**body, "answer": None}):
            manager._call.reset_mock()
            with self.assertRaises(ValueError):
                manager.request_api("POST", REST["answer"][1], json=bad, expected_epoch=7)
            manager._call.assert_not_called()

    def test_request_api_validates_bodies_before_transport_and_excludes_session_from_body(self):
        manager = AccountManager.__new__(AccountManager)
        manager._call = Mock(return_value={"status": "active", "id": SESSION})
        for operation, arguments in REQUESTS.items():
            method, path = REST[operation]
            body = None if operation == "read" else {key: value for key, value in arguments.items() if key != "session_id"}
            manager.request_api(method, path, json=body, expected_epoch=7)
            sent = manager._call.call_args.kwargs
            self.assertEqual((sent["method"], sent["path"], sent["expected_epoch"]), (method, path, 7))
            self.assertEqual(sent.get("body"), body)
        manager._call.reset_mock()
        for method, path, body, params in (
            ("POST", "/v1/quiz/sessions", {**SETUP, "request_id": REQUEST, "tenant_id": "other"}, None),
            ("POST", REST["answer"][1], ANSWER, None),
            ("POST", REST["answer"][1], {"question_id": QUESTION, "request_id": REQUEST, "answer": "x" * 501}, None),
            ("POST", REST["abandon"][1], {"session_id": SESSION}, None),
            ("POST", REST["abandon"][1], {"question_id": QUESTION}, None),
            ("GET", REST["abandon"][1], None, None),
            ("GET", REST["read"][1], {}, None),
            ("GET", REST["read"][1], None, {"tenant": "other"}),
            ("GET", REST["read"][1] + "?tenant=other", None, None),
            ("GET", "/v1/quiz/sessions/../settings", None, None),
            ("DELETE", REST["read"][1], None, None),
            ("POST", "/v1/quiz/sessions/" + SESSION + "/unknown", {}, None),
        ):
            with self.subTest(path=path, body=body), self.assertRaises(ValueError):
                manager.request_api(method, path, json=body, params=params, expected_epoch=7)
        for epoch in (None, True, -1, "7"):
            with self.subTest(epoch=epoch), self.assertRaises(AccountError):
                manager.request_api("POST", "/v1/quiz/preview", json=SETUP, expected_epoch=epoch)
        manager._call.assert_not_called()

    def test_safe_quiz_error_statuses_pass_through_without_weakening_other_routes(self):
        with tempfile.TemporaryDirectory() as directory:
            manager = AccountManager(state_path=Path(directory) / "account.json", credentials=object())
            self.addCleanup(manager.close)
            with manager.state.locked() as state:
                state.update(mode="cloud", state="connected", epoch=7)
            manager._provider = AsyncMock(return_value=object())
            received = []
            response_status = 200
            change_epoch = False

            async def handle(request):
                received.append((request.method, str(request.url), json.loads(request.content) if request.content else None))
                if change_epoch:
                    with manager.state.locked() as state:
                        state["epoch"] = 8
                return httpx.Response(response_status, json={"status": "failed", "error": "quiz_fixture_failure"})

            @asynccontextmanager
            async def client(_provider):
                async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as session:
                    yield session

            manager._client = client
            for response_status in (200, 201, 400, 404, 409, 422):
                result = asyncio.run(manager._remote(7, path=REST["answer"][1], method="POST", body={
                    "question_id": QUESTION, "answer": "actual answer", "request_id": REQUEST}))
                self.assertEqual(result, {"status": "failed", "error": "quiz_fixture_failure"})
                self.assertEqual(manager.state.read()["state"], "connected")
            self.assertTrue(all(url == API_ORIGIN + REST["answer"][1] for _, url, _ in received))
            response_status = 409
            with self.assertRaises(AccountError) as raised:
                asyncio.run(manager._remote(7, path="/v1/changes"))
            self.assertEqual(raised.exception.code, "cloud_request_failed")
            response_status = 200
            change_epoch = True
            with self.assertRaises(AccountError) as raised:
                asyncio.run(manager._remote(7, path=REST["read"][1]))
            self.assertEqual(raised.exception.code, "account_changed")


if __name__ == "__main__":
    unittest.main()
