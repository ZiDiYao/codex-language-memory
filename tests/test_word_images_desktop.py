"""Word-image routing checks without user records or external network requests."""

from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock

from pydantic import ValidationError

from dashboard_actions import dispatch
from desktop_account import AccountError, AccountManager
from desktop_store import CloudAccountUnavailable, CloudFeatureUnavailable, RoutingStore
from store import LearningSettings, SettingsPatch, Store


SESSION = "3b90334e-08cd-4e9b-811e-9b731344f632"
QUESTION = "7b90334e-08cd-4e9b-811e-9b731344f632"


class NoLocal:
    def __getattr__(self, name):
        raise AssertionError("image lookup must not access SQLite")


class Account:
    def __init__(self):
        self.mode, self.state, self.epoch = "cloud", "connected", 3
        self.calls = []
        self.after_call = None

    def status(self):
        return {"mode": self.mode, "state": self.state, "epoch": self.epoch}

    def request_api(self, method, path, params=None, json=None, *, expected_epoch=None):
        if expected_epoch != self.epoch:
            raise AssertionError("missing account binding")
        self.calls.append((method, path, params, json, expected_epoch))
        if self.after_call:
            self.after_call()
        return {"status": "ok", "image": {"status": "not_needed"}}


class WordImageDesktopTests(unittest.TestCase):
    def test_setting_defaults_and_persists_without_other_preference_changes(self):
        self.assertTrue(LearningSettings().word_images_enabled)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "test.sqlite3"
            store = Store(path)
            before = store.settings()
            self.assertTrue(before["word_images_enabled"])
            store.settings(SettingsPatch(word_images_enabled=False))
            self.assertEqual(Store(path).settings(), {**before, "word_images_enabled": False})
            store.settings(SettingsPatch(ui_language="zh"))
            self.assertFalse(store.settings()["word_images_enabled"])
        for value in ("false", 0, None):
            with self.subTest(value=value), self.assertRaises(ValidationError):
                LearningSettings(word_images_enabled=value)
        for value in ("false", 0):
            with self.subTest(value=value), self.assertRaises(ValidationError):
                SettingsPatch(word_images_enabled=value)

    def test_image_actions_require_epoch_and_route_only_validated_identifiers(self):
        account = Account()
        store = RoutingStore(NoLocal(), account)
        requests = [("points/image", {"record_id": 900}, "/v1/points/900/image"),
                    ("quiz/image", {"session_id": SESSION.upper(), "question_id": QUESTION.upper()},
                     f"/v1/quiz/sessions/{SESSION}/questions/{QUESTION}/image")]
        for action, arguments, path in requests:
            with self.subTest(action=action):
                with self.assertRaisesRegex(CloudAccountUnavailable, "connection_epoch_required"):
                    dispatch(store, {"action": action, "arguments": arguments})
                self.assertEqual(dispatch(store, {"action": action, "arguments": arguments, "expected_epoch": 3}),
                                 {"status": "ok", "image": {"status": "not_needed"}})
                self.assertEqual(account.calls[-1], ("GET", path, None, None, 3))
        before = len(account.calls)
        for action, arguments in (("points/image", {"record_id": 900, "url": "https://untrusted.example"}),
                                  ("points/image", {"record_id": True}),
                                  ("points/image", {"record_id": 9007199254740992}),
                                  ("quiz/image", {"session_id": SESSION, "question_id": "not-a-uuid"}),
                                  ("quiz/image", {"session_id": SESSION, "question_id": QUESTION, "answer": "hidden"})):
            with self.subTest(action=action, arguments=arguments), self.assertRaises(ValueError):
                dispatch(store, {"action": action, "arguments": arguments, "expected_epoch": 3})
        self.assertEqual(len(account.calls), before)

    def test_lookup_does_not_import_records_and_discards_response_after_account_change(self):
        account = Account()
        migration = Mock()
        migration.ensure.side_effect = AssertionError("image reads must not start an import")
        store = RoutingStore(NoLocal(), account, migration=migration)
        store.point_image(900)
        migration.ensure.assert_not_called()
        account.after_call = lambda: setattr(account, "epoch", account.epoch + 1)
        with self.assertRaisesRegex(CloudAccountUnavailable, "account_changed"):
            store.quiz_image({"session_id": SESSION, "question_id": QUESTION})
        account.mode = "local"
        store = RoutingStore(NoLocal(), account, cloud_only=False)
        for operation in (lambda: store.point_image(900), lambda: store.quiz_image({"session_id": SESSION, "question_id": QUESTION})):
            with self.assertRaises(CloudFeatureUnavailable):
                operation()

    def test_account_rest_allowlist_requires_exact_image_paths_and_epoch(self):
        manager = AccountManager.__new__(AccountManager)
        manager._call = Mock(return_value={"status": "ok", "image": {"status": "disabled"}})
        paths = ["/v1/points/900/image", f"/v1/quiz/sessions/{SESSION}/questions/{QUESTION}/image"]
        for path in paths:
            with self.subTest(path=path):
                with self.assertRaises(AccountError) as raised:
                    manager.request_api("GET", path)
                self.assertEqual(raised.exception.code, "connection_epoch_required")
                manager.request_api("GET", path, expected_epoch=3)
                manager._call.assert_called_with(path=path, method="GET", expected_epoch=3)
        before = manager._call.call_count
        invalid = ["/v1/points/0/image", "/v1/points/9007199254740992/image", "/v1/points/1/image?url=x",
                   "/v1/points/1/image/", "https://untrusted.example/v1/points/1/image",
                   f"/v1/quiz/sessions/{SESSION}/questions/bad/image"]
        for path in invalid:
            with self.subTest(path=path), self.assertRaises(AccountError):
                manager.request_api("GET", path, expected_epoch=3)
        for path in paths:
            for kwargs in ({"method": "POST"}, {"params": {}}, {"json": {}}):
                values = {"method": "GET", "path": path, "expected_epoch": 3, **kwargs}
                with self.subTest(values=values), self.assertRaises(AccountError):
                    manager.request_api(**values)
        self.assertEqual(manager._call.call_count, before)


if __name__ == "__main__":
    unittest.main()
