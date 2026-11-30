"""Feedback contact routing uses disposable fixtures and never sends mail."""

import unittest
from unittest.mock import Mock

from pydantic import ValidationError

from dashboard_actions import dispatch
from desktop_account import AccountError, AccountManager
from desktop_store import CloudAccountUnavailable, CloudFeatureUnavailable, RoutingStore
from mcp_app import AppTransport


class ForbiddenLocal:
    def __getattr__(self, name):
        raise AssertionError("Feedback must not read or write learning data: " + name)


class FeedbackAccount:
    def __init__(self):
        self.mode, self.state, self.epoch = "cloud", "connected", 7
        self.calls = []
        self.result = {"status": "unavailable"}
        self.after_call = None

    def status(self):
        return {"mode": self.mode, "state": self.state, "epoch": self.epoch}

    def request_api(self, method, path, *, expected_epoch):
        self.calls.append((method, path, expected_epoch))
        if self.after_call:
            self.after_call()
        return self.result


def fixture():
    account = FeedbackAccount()
    migration = Mock()
    migration.ensure.side_effect = AssertionError("Feedback must not import learning records")
    return account, RoutingStore(ForbiddenLocal(), account, cloud_only=False, migration=migration), migration


def request(epoch=7, arguments=None):
    return {"action": "feedback/contact", "arguments": {} if arguments is None else arguments,
            "expected_epoch": epoch}


class FeedbackBridgeTests(unittest.TestCase):
    def test_fixed_cloud_read_preserves_ready_and_unconfigured_states_without_inventing_a_recipient(self):
        account, store, migration = fixture()
        transport = AppTransport(store)
        for data in ({"status": "unavailable"},
                     {"status": "ready", "href": "mailto:owner%40example.invalid?subject=Sayrove%20feedback"}):
            account.result = data
            self.assertEqual(transport.request("api", request()), {"status": 200, "data": data})
            self.assertEqual(account.calls[-1], ("GET", "/v1/feedback/contact", 7))
        migration.ensure.assert_not_called()

    def test_client_cannot_supply_an_email_target_url_account_or_storage_path(self):
        account, store, _ = fixture()
        for arguments in ({"email": "other@example.invalid"}, {"href": "mailto:other@example.invalid"},
                          {"url": "https://example.invalid"}, {"tenant_id": "other"}, {"path": "config"}):
            with self.subTest(arguments=arguments), self.assertRaises(ValidationError):
                dispatch(store, request(arguments=arguments))
        self.assertEqual(account.calls, [])

    def test_missing_stale_and_changed_account_epochs_never_return_a_contact_from_an_old_request(self):
        for epoch in (None, 6):
            account, store, _ = fixture()
            with self.subTest(epoch=epoch), self.assertRaises(CloudAccountUnavailable):
                dispatch(store, request(epoch=epoch))
            self.assertEqual(account.calls, [])
        account, store, _ = fixture()
        account.after_call = lambda: setattr(account, "epoch", 8)
        with self.assertRaises(CloudAccountUnavailable) as raised:
            dispatch(store, request())
        self.assertEqual(raised.exception.code, "account_changed")

    def test_local_or_disconnected_mode_has_no_fallback_and_no_learning_import(self):
        for mode, state, error in (("local", "connected", CloudFeatureUnavailable),
                                   ("cloud", "signed_out", CloudAccountUnavailable),
                                   ("cloud", "connecting", CloudAccountUnavailable),
                                   ("cloud", "error", CloudAccountUnavailable)):
            account, store, migration = fixture()
            account.mode, account.state = mode, state
            with self.subTest(mode=mode, state=state), self.assertRaises(error):
                dispatch(store, request())
            self.assertEqual(account.calls, [])
            migration.ensure.assert_not_called()

    def test_rest_boundary_only_accepts_the_fixed_get_route_with_no_body_or_query(self):
        manager = AccountManager.__new__(AccountManager)
        manager._call = Mock(return_value={"status": "unavailable"})
        self.assertEqual(manager.request_api("GET", "/v1/feedback/contact", expected_epoch=7),
                         {"status": "unavailable"})
        self.assertEqual(manager._call.call_args.kwargs,
                         {"path": "/v1/feedback/contact", "method": "GET", "expected_epoch": 7})
        manager._call.reset_mock()
        for method, path, parameters in (
            ("POST", "/v1/feedback/contact", {}),
            ("PATCH", "/v1/feedback/contact", {}),
            ("GET", "/v1/feedback/contact", {"params": {}}),
            ("GET", "/v1/feedback/contact", {"params": {"email": "other@example.invalid"}}),
            ("GET", "/v1/feedback/contact", {"json": {}}),
            ("GET", "/v1/feedback/contact?target=other", {}),
            ("GET", "/v1/feedback/contacts", {}),
        ):
            with self.subTest(method=method, path=path, parameters=parameters), self.assertRaises(AccountError):
                manager.request_api(method, path, expected_epoch=7, **parameters)
        for epoch in (None, True, -1, "7"):
            with self.subTest(epoch=epoch), self.assertRaises(AccountError):
                manager.request_api("GET", "/v1/feedback/contact", expected_epoch=epoch)
        manager._call.assert_not_called()


if __name__ == "__main__":
    unittest.main()
