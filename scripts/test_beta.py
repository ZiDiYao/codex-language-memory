"""Acceptance test the extracted, frozen release without a Python executable on PATH."""

import argparse
import asyncio
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
from datetime import datetime, timedelta
from pathlib import Path
from urllib.request import Request, urlopen

import tomlkit
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from installer import Locations, inventory


async def exercise(archive):
    checks = []
    with tempfile.TemporaryDirectory(prefix="Language Memory Beta QA ") as temporary:
        root = Path(temporary)
        extracted = root / "Downloaded Release"
        subprocess.run(["/usr/bin/ditto", "-x", "-k", str(archive), str(extracted)], check=True)
        package = next(extracted.glob("language-memory-*"))
        metadata = json.loads((package / "release.json").read_text())
        sandbox = root / "New User With Spaces"
        locations = Locations.default(sandbox)
        locations.config.parent.mkdir(parents=True)
        locations.config.write_text('# Existing preferences\nmodel = "keep-existing-model"\n[mcp_servers.unrelated]\ncommand = "keep-existing-tool"\n')
        environment = {key: value for key, value in os.environ.items() if key not in ("PYTHONHOME", "PYTHONPATH", "VIRTUAL_ENV", "LANGUAGE_MEMORY_DB", "LANGUAGE_MEMORY_PDF_FONT")}
        environment["PATH"] = "/usr/bin:/bin"

        def command(folder, name):
            result = subprocess.run([str(folder / name), "--sandbox-root", str(sandbox), "--json"],
                                    env=environment, capture_output=True, text=True, timeout=180, cwd=root)
            if result.returncode:
                raise AssertionError(result.stderr + result.stdout)
            return json.loads(result.stdout)

        def configuration():
            return tomlkit.parse(locations.config.read_text())["mcp_servers"]["language_memory"].unwrap()

        def parameters():
            config = configuration()
            return StdioServerParameters(command=config["command"], args=[*config["args"], "--sandbox-root", str(sandbox)],
                                         env={**environment, **config["env"]}, cwd=config["cwd"])

        async def call(session, name, arguments=None):
            result = await session.call_tool(name, arguments)
            assert not result.isError, result.content
            return result.structuredContent

        def snapshot():
            with sqlite3.connect(locations.database) as db:
                return {name: db.execute(f"SELECT * FROM {name} ORDER BY 1").fetchall() for name in (
                    "knowledge", "knowledge_views", "settings", "capture_preferences", "encounters", "review_events", "memory_states", "learner_preferences", "export_receipts", "study_sessions", "study_items", "study_answers")}

        # The fixture uses the same executable with an earlier package version. It tests
        # release switching, not compatibility with an unreleased historical executable.
        previous = root / "Earlier Beta Fixture"
        shutil.copytree(package, previous, symlinks=True)
        old_version = "0.1.0-beta.1"
        plugin = json.loads((previous / "plugin.json").read_text())
        plugin["version"] = old_version
        (previous / "plugin.json").write_text(json.dumps(plugin, indent=2))
        (previous / "release.json").write_text(json.dumps({**metadata, "version": old_version, **inventory(previous)}))
        assert command(previous, "Install.command")["status"] == "installed"
        checks.append("Extracted command installs a bundled runtime into an empty profile with spaces in its path")
        assert command(previous, "Install.command")["status"] == "already_installed"
        checks.append("Repeated installation is idempotent")

        error_log = (root / "runtime-stderr.log").open("w+")
        async with stdio_client(parameters(), errlog=error_log) as streams, ClientSession(*streams) as session:
            await session.initialize()
            tools = (await session.list_tools()).tools
            assert len(tools) == 26 and {"list_scenes", "capture_points", "capture_and_context"} <= {tool.name for tool in tools}
            assert next(tool for tool in tools if tool.name == "memory_app_request").annotations.destructiveHint is True
            assert not {"record_view", "record_point_view", "mark_viewed", "save_counts"} & {tool.name for tool in tools}
            sidebar_uri = next(tool for tool in tools if tool.name == "open_memory_app").meta["ui"]["resourceUri"]
            assert sidebar_uri.startswith("ui://language-memory/sidebar-") and sidebar_uri != "ui://language-memory/sidebar-v1.html"
            sidebar = (await session.read_resource(sidebar_uri)).contents[0]
            assert sidebar.mimeType == "text/html;profile=mcp-app"
            assert '<div id="records"' in sidebar.text
            assert sidebar.meta["openai/ui"]["preferredDisplayMode"] == "fullscreen"
            assert (await call(session, "open_memory_app"))["ready"]
            bridge = await call(session, "memory_app_request", {"route": "api", "payload": {
                "action": "settings/read", "arguments": {}}})
            assert bridge["status"] == 200 and bridge["data"]["enabled"]
            speech_state = await call(session, "memory_app_request", {"route": "api", "payload": {
                "action": "speech/status", "arguments": {}}})
            assert speech_state["status"] == 200 and not speech_state["data"]["playing"]
            checks.append("Frozen sidebar resource and app-only MCP transport work without Node or Python on PATH")
            points = [{"kind": "word", "language": "en", "title": "approach", "sense_key": "method",
                       "meaning": "A way of doing something.", "explanation": "A countable noun describing a method.",
                       "context": "We need a fresh approach.", "scenes": ["Work & projects", "Problem solving"],
                       "examples": [{"text": "Try a different approach."}, {"text": "This approach saves time."}]},
                      {"kind": "expression", "language": "ja", "title": "ありがとうございます", "sense_key": "polite thanks",
                       "meaning": "Thank you, politely.", "explanation": "Use this to express polite gratitude.",
                       "scenes": ["Work & projects", "Social interactions"],
                       "examples": [{"text": "ありがとうございます。", "translation": "Thank you."},
                                    {"text": "お手伝いいただき、ありがとうございます。", "translation": "Thank you for your help."}]}]
            saved = await call(session, "save_points", {"request_id": "beta-save-once", "items": points})
            record_id = saved["results"][0]["id"]
            disposable = await call(session, "save_points", {"request_id": "beta-native-delete", "items": [
                {**points[0], "title": "Native deletion fixture"}]})
            disposable_id = disposable["results"][0]["id"]
            for expected in ("deleted", "not_found"):
                removed = await call(session, "memory_app_request", {"route": "api", "payload": {
                    "action": "points/delete", "arguments": {"record_id": disposable_id}}})
                assert removed == {"status": 200, "data": {"status": expected, "id": disposable_id}}, removed
            assert {record["id"] for record in (await call(session, "find_points"))["records"]} == {
                record["id"] for record in saved["results"]}
            checks.append("Frozen native page deletion succeeds, repeats safely, and preserves unrelated fixture records")
            before_favorite = (await call(session, "find_points", {"keyword": "approach"}))["records"][0]
            assert before_favorite["favorite"] is False
            marked = await call(session, "update_point", {"record_id": record_id,
                "patch": {"favorite": True}, "expected_revision": before_favorite["revision"]})
            assert marked["record"]["favorite"] is True
            assert marked["record"]["encounter_count"] == before_favorite["encounter_count"]
            assert marked["record"]["last_seen_at"] == before_favorite["last_seen_at"]
            only_saved = await call(session, "find_points", {"favorite": True, "language": "en"})
            assert [item["id"] for item in only_saved["records"]] == [record_id]
            assert (await call(session, "find_points", {"favorite": False, "language": "en"}))["records"] == []
            checks.append("Frozen favorite updates persist without changing save counts or last-seen dates")
            view_filters = {"include_variants": True, "language": "en"}
            view_key = json.dumps(view_filters, separators=(",", ":"))
            versions_before_view = await call(session, "memory_app_request", {"route": "api", "payload": {
                "action": "changes/read", "arguments": {}}})
            history_view = {"anchor_id": record_id, "anchor_top": -12.5, "scroll_y": 800,
                            "loaded_count": 20, "expanded_ids": [record_id],
                            "latest_point_id": versions_before_view["data"]["latest_point_id"]}
            view_saved = await call(session, "memory_app_request", {"route": "api", "payload": {
                "action": "history/view/write", "arguments": {
                    "filter_key": view_key, "filters": view_filters, "view": history_view}}})
            assert view_saved["status"] == 200 and view_saved["data"]["view"] == history_view
            versions_after_view = await call(session, "memory_app_request", {"route": "api", "payload": {
                "action": "changes/read", "arguments": {}}})
            assert versions_after_view == versions_before_view, "UI position must not create learning or preference changes"
            scenes = await call(session, "list_scenes")
            assert next(scene for scene in scenes["scenes"] if scene["name"] == "Work & projects")["count"] == 2
            in_scene = await call(session, "find_points", {"scene": "Work & projects", "kind": "word", "language": "en"})
            assert [item["id"] for item in in_scene["records"]] == [record_id]
            scene_bridge = await call(session, "memory_app_request", {"route": "api", "payload": {
                "action": "scenes/list", "arguments": {"language": "ja", "kind": "expression"}}})
            assert scene_bridge["status"] == 200 and scene_bridge["data"]["total"] == 1
            for index, name in enumerate(("\ufdfa" * 5, "Work, meetings")):
                invalid = await call(session, "save_points", {"request_id": f"beta-scene-invalid-{index}",
                    "items": [{**points[0], "title": "invalid scene name", "scenes": [name]}]})
                assert invalid["results"][0]["status"] == "failed"
            checks.append("Frozen scene catalog, overlapping memberships and combined scene/type/language filters work through MCP and the app bridge")
            assert (await call(session, "save_points", {"request_id": "beta-save-once", "items": points}))["replayed"]
            movement = {**points[0], "sense_key": "move closer", "meaning": "To move toward something.",
                        "explanation": "As a verb, approach can describe coming closer.",
                        "examples": [{"text": "The train approached the station."},
                                     {"text": "She approached the entrance slowly."}]}
            repeat_args = {"request_id": "beta-repeated-word", "items": [points[0], movement]}
            merged = await call(session, "save_points", repeat_args)
            assert all(item["id"] == record_id and item["encounter_count"] == 2 for item in merged["results"])
            assert (await call(session, "save_points", repeat_args))["replayed"]
            repeated = (await call(session, "find_points", {"keyword": "approach"}))["records"]
            assert len(repeated) == 1 and repeated[0]["repeat_priority"] == 1
            assert repeated[0]["favorite"] is True
            assert movement["meaning"] in repeated[0]["note"] and points[0]["meaning"] in repeated[0]["note"]
            repeated_only = await call(session, "find_points", {"min_encounters": 2})
            assert [item["id"] for item in repeated_only["records"]] == [record_id]
            created = repeated[0]["created_at"]
            just_after_created = (datetime.fromisoformat(created) + timedelta(microseconds=1)).isoformat(timespec="microseconds")
            combined = await call(session, "find_points", {"favorite": True, "language": "en",
                "date_field": "created_at", "start_at": created, "end_at": just_after_created,
                "min_encounters": 2, "max_encounters": 2, "viewed": False})
            assert [item["id"] for item in combined["records"]] == [record_id]
            exclusive = await call(session, "find_points", {"date_field": "created_at", "end_at": created})
            assert exclusive["records"] == []
            checks.append("Frozen advanced filters combine inclusive UTC dates, exclusive end dates, save counts and existing filters")
            before_count_read = snapshot()
            save_counts = await call(session, "memory_app_request", {"route": "api", "payload": {
                "action": "points/save-counts", "arguments": {}}})
            assert save_counts == {"status": 200, "data": {"total": 2, "once": 1, "repeated": 1}}
            scoped_counts = await call(session, "memory_app_request", {"route": "api", "payload": {
                "action": "points/save-counts", "arguments": {"favorite": True, "viewed": False,
                    "language": "en", "date_field": "created_at", "start_at": created, "end_at": just_after_created}}})
            assert scoped_counts == {"status": 200, "data": {"total": 1, "once": 0, "repeated": 1}}
            assert snapshot() == before_count_read
            checks.append("Frozen save-count option totals use the other filter scope without changing records or adding an MCP tool")
            before_expansion = snapshot()
            expansion_versions = await call(session, "memory_app_request", {"route": "api", "payload": {
                "action": "changes/read", "arguments": {}}})
            first_view_rows = None
            for _ in range(2):
                viewed = await call(session, "memory_app_request", {"route": "api", "payload": {
                    "action": "points/view", "arguments": {"record_id": record_id}}})
                assert viewed == {"status": 200, "data": {"status": "recorded", "record_id": record_id, "viewed": True}}
                view_rows = snapshot()["knowledge_views"]
                if first_view_rows is None:
                    first_view_rows = view_rows
                else:
                    assert view_rows == first_view_rows, "Reopening must preserve the first viewed_at timestamp"
            assert len(first_view_rows) == 1 and first_view_rows[0][0] == record_id
            after_expansion = snapshot()
            assert {name: rows for name, rows in after_expansion.items() if name != "knowledge_views"} == {
                name: rows for name, rows in before_expansion.items() if name != "knowledge_views"}
            assert await call(session, "memory_app_request", {"route": "api", "payload": {
                "action": "changes/read", "arguments": {}}}) == expansion_versions
            assert (await call(session, "find_points", {"keyword": "approach"}))["records"][0] == repeated[0]
            assert [item["id"] for item in (await call(session, "find_points", {"viewed": True}))["records"]] == [record_id]
            assert [item["id"] for item in (await call(session, "find_points", {"viewed": False}))["records"]] == [saved["results"][1]["id"]]
            checks.append("Frozen first-expanded-view metadata is idempotent and filterable without changing learning records or versions")
            priority_queue = await call(session, "review_queue", {"language": "en"})
            assert priority_queue["records"][0]["review_reason"] == "repeated_question"
            checks.append("Repeated words merge meanings, move to the top, count once per encounter and gain review priority without retry inflation")
            await call(session, "update_settings", {"patch": {"ui_language": "fr"}})
            await call(session, "update_learning_preferences", {"language": "en", "patch": {"explanation_language": "zh"}})
            review = {"record_id": record_id, "request_id": "beta-review-once", "review": {"result": "incorrect"}}
            assert (await call(session, "record_review", review))["scheduled"]
            assert (await call(session, "record_review", review))["replayed"]
            queue = await call(session, "review_queue", {"language": "en", "include_upcoming": True})
            assert queue["counts"]["eligible"] == 1
            assert queue["records"][0]["last_attempt"]["result"] == "incorrect"
            excluded = await call(session, "review_queue", {
                "language": "en", "include_upcoming": True, "exclude_ids": [record_id],
            })
            assert excluded["records"] == [] and excluded["counts"]["eligible"] == 0
            checks.append("Guided study reads the latest attempt and excludes completed round items without writes")
            page = await call(session, "open_memory_page")
            with urlopen(page["url"]) as response:
                assert "Sayrove" in response.read().decode()
            for asset in ("entry-editor.js", "history-model.js", "scene-model.js", "export-dialog.js", "export-model.js", "date-range.js"):
                with urlopen(page["url"] + asset) as response:
                    assert response.status == 200 and response.read()
            point = (await call(session, "find_points"))["records"][0]
            changed = await call(session, "update_point", {"record_id": point["id"],
                "patch": {"note": "My editable note\n\nAny text can change."}, "expected_revision": point["revision"]})
            assert changed["status"] == "updated"
            assert changed["record"]["note"] == "My editable note\n\nAny text can change."
            stale = await call(session, "update_point", {"record_id": point["id"],
                "patch": {"note": "Stale edit."}, "expected_revision": point["revision"]})
            assert stale["error"] == "edit_conflict"
            scoped = await call(session, "export_points", {"request": {"format": "json", "record_ids": [point["id"]]}})
            assert scoped["count"] == 1
            terms = await call(session, "export_points", {"request": {
                "format": "json", "record_ids": [point["id"]], "content": "terms",
                "kinds": ["word", "expression"], "start_at": point["created_at"],
            }})
            assert json.loads(Path(terms["path"]).read_text())["records"] == [{"title": "My editable note"}]
            selected = await call(session, "export_points", {"request": {
                "format": "json", "record_ids": [point["id"]], "content": "sections", "fields": ["explanation"],
            }})
            assert json.loads(Path(selected["path"]).read_text())["records"] == [
                {"title": point["title"], "explanation": point["explanation"] + "\n\n" + movement["explanation"]}]
            checks.append("Frozen MCP filters by date and multiple types and excludes unselected content from exports")
            for kind in ("pdf", "docx", "xlsx", "notion", "json"):
                export = await call(session, "export_points", {"request": {"format": kind}})
                assert export["count"] == 2 and export["format"] == kind, export
                assert Path(export["path"]).is_file()
            checks.append("Frozen MCP exposes 26 tools and saves multilingual data, reviews, preferences, page assets and all five exports")
            with urlopen(Request(page["url"] + "api", data=json.dumps({
                "action": "exports/history", "arguments": {},
            }).encode(), headers={"Content-Type": "application/json", "X-Language-Memory": "1"})) as response:
                receipt = json.load(response)["last_export"]
                assert receipt["count"] == 2 and receipt["format"] == "json" and receipt["through_at"]
            checks.append("Calendar assets and shared export history are available in the frozen page; receipts survive release switching")
            study = (await call(session, "start_study", {
                "request_id": "beta-study-round", "language": "en", "include_upcoming": True}))["session"]
            point = study["current"]["record"]
            study = (await call(session, "prepare_study_question", {
                "session_id": study["id"], "expected_version": study["version"],
                "record_id": point["id"], "expected_revision": point["revision"],
                "prompt": "Explain the current note.", "assisted": True}))["session"]
            answer_args = {"session_id": study["id"], "expected_version": study["version"],
                           "request_id": "beta-study-answer", "review": {"result": "correct", "answer": "My explanation."}}
            outcome = await call(session, "submit_study_answer", answer_args)
            assert outcome["session"]["state"] == "completed" and not outcome["review"]["scheduled"]
            assert (await call(session, "submit_study_answer", answer_args))["replayed"]
            study = (await call(session, "start_study", {
                "request_id": "beta-study-pending", "language": "en", "include_upcoming": True}))["session"]
            point = study["current"]["record"]
            await call(session, "prepare_study_question", {
                "session_id": study["id"], "expected_version": study["version"],
                "record_id": point["id"], "expected_revision": point["revision"],
                "prompt": "Explain the current note.", "assisted": True})
            before = snapshot()
            updated = command(package, "Install.command")
            assert updated["status"] == "updated" and updated["version"] == metadata["version"]
            assert snapshot() == before
            assert Path(updated["database_backup"]).is_file()
            assert len((await call(session, "find_points"))["records"]) == 2
            with urlopen(page["url"] + "app.js") as response:
                assert response.status == 200
            checks.append("Upgrade backs up and preserves records, encounters, FSRS state and preferences while the previous process remains readable")

        async with stdio_client(parameters(), errlog=error_log) as streams, ClientSession(*streams) as session:
            await session.initialize()
            assert (await call(session, "get_settings"))["ui_language"] == "fr"
            reopened_view = await call(session, "memory_app_request", {"route": "api", "payload": {
                "action": "history/view/read", "arguments": {}}})
            assert reopened_view["status"] == 200 and reopened_view["data"]["filter_key"] == view_key
            assert reopened_view["data"]["view"] == history_view
            checks.append("Frozen private library position survives upgrade and restart without changing learning records or preferences")
            assert (await call(session, "find_points", {"scene": "Problem solving", "language": "en"}))["records"][0]["id"] == record_id
            assert [item["id"] for item in (await call(session, "find_points", {"viewed": True, "min_encounters": 2}))["records"]] == [record_id]
            resumed = (await call(session, "get_study", {"language": "en"}))["session"]
            assert resumed["current"]["prompt"] == "Explain the current note."
            assert resumed["current"]["assisted"] is True
            checks.append("A pending study question and assistance flag survive upgrade and runtime restart")
            assert (await call(session, "get_learning_profile", {"language": "en"}))["rated_reviews"] == 1
            assert len((await call(session, "get_point_history", {"record_id": record_id}))["reviews"]) == 2
        error_log.flush()
        error_log.seek(0)
        assert "Traceback" not in error_log.read(), "The frozen MCP emitted a traceback during operation or shutdown"
        error_log.close()
        checks.append("Restarted upgraded MCP reads the same persistent state")
        assert command(package, "Roll Back.command")["version"] == old_version
        assert snapshot() == before
        checks.append("Explicit binary rollback preserves current learning data")
        assert command(package, "Install.command")["version"] == metadata["version"]
        assert command(package, "Uninstall.command")["status"] == "uninstalled"
        assert snapshot() == before
        assert not command(package, "Check Installation.command")["mcp_registered"]
        assert command(package, "Install.command")["status"] == "updated"
        assert snapshot() == before
        checks.append("Uninstall disconnects only this integration; reinstall reconnects retained data")
        config = tomlkit.parse(locations.config.read_text())
        assert config["model"] == "keep-existing-model"
        assert config["mcp_servers"]["unrelated"]["command"] == "keep-existing-tool"
        assert "# Existing preferences" in locations.config.read_text()
        checks.append("Unrelated Codex configuration and comments survive the entire lifecycle")
    return {"status": "passed", "release": metadata["version"], "checks": checks,
            "limits": "Isolated profile on the build Mac; not a separate clean Mac or a notarized download test. Upgrade fixture shares the current executable."}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("archive", type=Path)
    parser.add_argument("--report", type=Path)
    args = parser.parse_args()
    result = asyncio.run(exercise(args.archive.resolve()))
    content = json.dumps(result, indent=2)
    if args.report:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(content + "\n")
    print(content)


if __name__ == "__main__":
    main()
