import base64
import hashlib
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from mcp.server.fastmcp import FastMCP

from exports import ExportSelection, export_history
from mcp_app import APP_FILE, APP_URI, AppTransport, app_resource_uri, register_app
from store import Store
from test_memory import APPROACH, APP


class AppTransportTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.store = Store(Path(directory.name) / "app.sqlite3")
        point = dict(APPROACH, examples=[{"text": "Try a different approach."},
                                         {"text": "This approach saves time."}])
        self.record_id = self.store.save("sidebar-fixture", [point])["results"][0]["id"]
        self.bridge = AppTransport(self.store)

    def call(self, action, arguments=None):
        result = self.bridge.request("api", {"action": action, "arguments": arguments or {}})
        self.assertEqual(result["status"], 200, result)
        return result["data"]

    def test_native_ui_shares_data_settings_revisions_and_search(self):
        self.call("settings/update", {"ui_language": "fr", "first_language": "zh"})
        record = self.call("points/query", {"keyword": "app", "language": "en"})["records"][0]
        self.call("points/update", {"record_id": record["id"], "expected_revision": record["revision"],
                                   "patch": {"note": "approach\n\nMy edited note.", "status": "mastered"}})
        reopened = Store(self.store.path)
        self.assertEqual(reopened.settings()["ui_language"], "fr")
        current = reopened.query()["records"][0]
        self.assertEqual(current["note"], "approach\n\nMy edited note.")
        self.assertEqual(current["encounter_count"], 1)
        self.assertEqual(current["status"], "mastered")
        stale = self.call("points/update", {"record_id": record["id"], "expected_revision": record["revision"],
                                          "patch": {"note": "Old edit"}})
        self.assertEqual(stale["error"], "edit_conflict")
        self.assertIn("content", self.call("changes/read"))

    def test_export_is_binary_safe_and_receipt_only_changes_after_delivery(self):
        selection = ExportSelection(language="en")
        for format_name in ("json", "xlsx", "docx", "notion", "pdf"):
            response = self.bridge.request("export", {"format": format_name, "language": "en"})
            self.assertEqual(response["status"], 200, response)
            file = response["file"]
            content = base64.b64decode(file["blob"], validate=True)
            self.assertGreater(len(content), 50)
            if format_name == "json":
                self.assertEqual(json.loads(content)["records"][0]["id"], self.record_id)
        self.assertIsNone(export_history(self.store, selection)["last_export"])
        self.bridge.request("export_complete", {"receipt": file["receipt"]})
        history = export_history(self.store, selection)["last_export"]
        self.assertEqual((history["count"], history["format"]), (1, "pdf"))
        self.bridge.request("export_complete", {"receipt": file["receipt"]})
        self.assertEqual(export_history(self.store, selection)["last_export"], history)

    def test_native_ui_deletion_reaches_the_store_and_retries_without_removing_other_entries(self):
        kept = self.store.save("retained-sidebar-fixture", [dict(APPROACH, title="retained approach")])["results"][0]["id"]
        before = self.store.get_point(kept)
        arguments = {"record_id": self.record_id}
        self.assertEqual(self.call("points/delete", arguments), {"status": "deleted", "id": self.record_id})
        self.assertEqual(self.call("points/read", arguments)["status"], "not_found")
        self.assertEqual(self.call("points/delete", arguments), {"status": "not_found", "id": self.record_id})
        self.assertEqual(self.store.get_point(kept), before)
        self.assertEqual([record["id"] for record in self.call("points/query")["records"]], [kept])

    def test_native_ui_deletion_rejects_invalid_targets_before_changing_records(self):
        before = self.store.get_point(self.record_id)
        for arguments in ({}, {"record_id": str(self.record_id)}, {"record_id": True}, {"record_id": 0},
                          {"record_id": -1}, {"record_id": self.record_id, "delete_all": True}):
            with self.subTest(arguments=arguments):
                self.assertEqual(self.bridge.request("api", {"action": "points/delete", "arguments": arguments}),
                                 {"status": 400, "data": {"error": "invalid_request"}})
        self.assertEqual(self.store.get_point(self.record_id), before)

    def test_bridge_rejects_unrecognized_actions_and_invalid_payloads(self):
        for route, payload in [
            ("api", None), ("api", []), ("api", "invalid"),
            ("api", {"action": [], "arguments": {}}),
            ("api", {"action": "shell", "arguments": {"command": "anything"}}),
            ("api", {"action": "settings/update", "arguments": {"ui_language": "invalid"}}),
            ("api", {"action": "points/query", "arguments": {}, "url": "https://example.com"}),
            ("api", {"action": "points/query", "arguments": {"keyword": "x" * 524288}}),
            ("export", {"format": "exe"}), ("export_complete", {"receipt": []}),
            ("unknown", {}),
        ]:
            self.assertEqual(self.bridge.request(route, payload)["status"], 400)
        self.assertEqual(len(self.store.query()["records"]), 1)


class AppProtocolTests(unittest.IsolatedAsyncioTestCase):
    async def test_changed_bundle_gets_a_new_advertised_uri_and_existing_servers_keep_their_snapshot(self):
        with tempfile.TemporaryDirectory() as directory:
            bundle = Path(directory) / "sidebar.html"
            store = Store(Path(directory) / "app.sqlite3")
            old_content = "<!doctype html><p>Old UI</p>"
            new_content = "<!doctype html><p>Updated UI 界面</p>"
            bundle.write_text(old_content, encoding="utf-8")
            with patch("mcp_app.APP_FILE", bundle):
                old_server = FastMCP("old")
                register_app(old_server, store)
                old_uri = next(tool for tool in await old_server.list_tools() if tool.name == "open_memory_app").meta["ui"]["resourceUri"]
                self.assertEqual(old_uri, app_resource_uri(old_content))
                bundle.write_text(new_content, encoding="utf-8")
                new_server = FastMCP("new")
                register_app(new_server, store)
            new_uri = next(tool for tool in await new_server.list_tools() if tool.name == "open_memory_app").meta["ui"]["resourceUri"]
            self.assertNotEqual(old_uri, new_uri)
            self.assertEqual(new_uri, app_resource_uri(new_content))
            self.assertEqual((await old_server.read_resource(old_uri))[0].content, old_content)
            self.assertEqual((await new_server.read_resource(new_uri))[0].content, new_content)
            self.assertEqual((await old_server.read_resource(APP_URI))[0].content, old_content)
            self.assertEqual((await new_server.read_resource(APP_URI))[0].content, new_content)

    async def test_stdio_discovers_global_entry_resource_and_app_only_actions(self):
        with tempfile.TemporaryDirectory() as directory:
            params = StdioServerParameters(command=sys.executable, args=[str(APP / "release_runtime.py"), "serve", "--sandbox-root", directory],
                cwd=directory, env={**os.environ, "LANGUAGE_MEMORY_DB": str(Path(directory) / "app.sqlite3")})
            async with stdio_client(params) as streams, ClientSession(*streams) as session:
                await session.initialize()
                tools = {tool.name: tool for tool in (await session.list_tools()).tools}
                self.assertEqual(tools["open_memory_app"].meta["openai/ui"]["entrypoints"], [{"type": "global"}])
                self.assertEqual(tools["memory_app_request"].meta["ui"]["visibility"], ["app"])
                self.assertTrue(tools["memory_app_request"].annotations.destructiveHint)
                resource_uri = tools["open_memory_app"].meta["ui"]["resourceUri"]
                self.assertNotEqual(resource_uri, APP_URI)
                self.assertIn(hashlib.sha256(APP_FILE.read_bytes()).hexdigest(), resource_uri)
                resource = (await session.read_resource(resource_uri)).contents[0]
                self.assertEqual(resource.mimeType, "text/html;profile=mcp-app")
                self.assertEqual(resource.meta["ui"]["csp"]["connectDomains"], [])
                self.assertEqual(resource.meta["ui"]["csp"]["resourceDomains"], ["data:"])
                self.assertEqual(resource.text, APP_FILE.read_text())
                original = (APP / "web/index.html").read_text().split("<body>", 1)[1]
                self.assertEqual(resource.text.split("<body>", 1)[1], original)
                self.assertIn((APP / "web/style.css").read_text(), resource.text)
                opened = await session.call_tool("open_memory_app")
                self.assertFalse(opened.isError)
                reply = await session.call_tool("memory_app_request", {"route": "api", "payload": {
                    "action": "settings/read", "arguments": {}}})
                self.assertEqual(reply.structuredContent["status"], 200)
                self.assertTrue(reply.structuredContent["data"]["enabled"])
