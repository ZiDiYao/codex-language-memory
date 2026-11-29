import os
import json
import sqlite3
import sys
import tempfile
import unittest
from urllib.request import urlopen
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

from store import Patch, Review, Store


APP = Path(__file__).resolve().parents[1]
APPROACH = {
    "kind": "word",
    "language": "en",
    "title": "approach",
    "sense_key": "method",
    "meaning": "A method or way of doing something.",
    "explanation": "Here approach is a countable noun describing a method, not movement toward something.",
    "context": "The new approach worked.",
    "examples": [{"text": "Try a different approach.", "translation": "试试另一种方法。"},
                 {"text": "Her approach to teaching is practical.", "translation": "她的教学方法很实用。"}],
}


class StoreTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "memory.sqlite3"
        self.store = Store(self.path)

    def test_search_ranks_titles_and_preserves_cursor_order(self):
        titles = ["mi", "mitigate", "in an academic setting", "approach"]
        for index, title in enumerate(titles):
            self.store.save(f"search-{index}", [dict(
                APPROACH, title=title, sense_key=f"sense-{index}",
                explanation="A minimal example in context.")])
        expected = titles
        self.assertEqual([r["title"] for r in self.store.query(keyword=" MI ")["records"]], expected)
        found, cursor = [], None
        for _ in expected:
            page = self.store.query(keyword="mi", limit=1, cursor=cursor)
            found.extend(r["title"] for r in page["records"])
            cursor = page["next_cursor"]
        self.assertEqual(found, expected)
        self.assertIsNone(cursor)
        page = self.store.query(keyword="mi", limit=1)
        with self.assertRaises(ValueError):
            self.store.query(keyword="approach", cursor=page["next_cursor"])
        self.assertEqual(self.store.query(keyword="zzzz")["records"], [])
        self.assertEqual(len(self.store.query(keyword="mi", language="ja")["records"]), 0)
        self.assertEqual(self.store.query()["records"][0]["title"], "approach")

    def test_favorite_filters_are_independent_of_mastery_and_scope_pagination(self):
        identifiers = []
        for index, title in enumerate(("saved new", "saved mastered", "plain new", "saved regional")):
            identifier = self.store.save(f"saved-filter-{index}", [dict(APPROACH, title=title,
                language="en-us" if index == 3 else "en", scenes=["Work"])])["results"][0]["id"]
            identifiers.append(identifier)
            self.store.update(identifier, Patch(favorite=index != 2, status="mastered" if index == 1 else "new"))
        before = self.store.versions()
        self.assertEqual({r["id"] for r in self.store.query(favorite=True)["records"]}, {identifiers[0], identifiers[1], identifiers[3]})
        self.assertEqual([r["id"] for r in self.store.query(favorite=False)["records"]], [identifiers[2]])
        self.assertEqual(len(self.store.query(favorite=None)["records"]), 4)
        self.assertEqual([r["id"] for r in self.store.query(favorite=True, status="mastered")["records"]], [identifiers[1]])
        self.assertEqual({r["id"] for r in self.store.query(favorite=True, language="en", kind="word", scene="Work")["records"]}, set(identifiers[:2]))
        first = self.store.query(favorite=True, limit=1)
        seen, page = [], first
        while True:
            seen.extend(r["id"] for r in page["records"])
            if not page["next_cursor"]:
                break
            page = self.store.query(favorite=True, limit=1, cursor=page["next_cursor"])
        self.assertEqual(set(seen), {identifiers[0], identifiers[1], identifiers[3]})
        for favorite in (False, None):
            with self.assertRaises(ValueError):
                self.store.query(favorite=favorite, cursor=first["next_cursor"])
        for invalid in (1, 0, "true", []):
            with self.assertRaises(ValueError):
                self.store.query(favorite=invalid)
        self.assertEqual(self.store.versions(), before)
        self.assertTrue(all(r["encounter_count"] == 1 for r in self.store.query()["records"]))

    def test_advanced_filters_use_exact_date_count_and_viewed_boundaries(self):
        def save_at(index, timestamp, request):
            with patch("store.now", return_value=timestamp):
                return self.store.save(request, [dict(APPROACH, title=f"advanced {index}")])["results"][0]["id"]
        timestamps = ["2026-11-01T00:00:00.000000+00:00", "2026-11-05T00:00:00.000000+00:00",
                      "2026-11-10T00:00:00.000001+00:00", "2026-11-11T00:00:00.000000+00:00"]
        ids = [save_at(index, timestamp, f"advanced-seed-{index}") for index, timestamp in enumerate(timestamps)]
        save_at(0, "2026-11-10T00:00:00.000000+00:00", "advanced-repeat-a")
        save_at(2, timestamps[2], "advanced-repeat-c1")
        save_at(2, timestamps[2], "advanced-repeat-c2")
        self.store.update(ids[0], Patch(favorite=True))
        self.store.update(ids[1], Patch(favorite=True, status="mastered"))
        self.store.record_view(ids[0])
        self.store.record_view(ids[2])
        bounds = {"start_at": "2026-11-10T00:00:00Z", "end_at": "2026-11-11T00:00:00Z"}
        found = lambda **filters: {record["id"] for record in self.store.query(**filters)["records"]}
        self.assertEqual(found(**bounds), {ids[0], ids[2]})
        self.assertEqual(found(date_field="created_at", **bounds), {ids[2]})
        self.assertEqual(found(start_at=bounds["start_at"], end_at="2026-11-10T00:00:00.000001Z"), {ids[0]})
        self.assertEqual(found(min_encounters=2, max_encounters=2), {ids[0]})
        self.assertEqual(found(viewed=True), {ids[0], ids[2]})
        self.assertEqual(found(viewed=False), {ids[1], ids[3]})
        self.assertEqual(found(favorite=True, viewed=True, min_encounters=2, **bounds), {ids[0]})
        self.assertEqual(found(min_encounters=9007199254740991), set())
        first = self.store.query(limit=1, min_encounters=2, viewed=True, **bounds)
        next_page = self.store.query(limit=1, min_encounters=2, viewed=True, cursor=first["next_cursor"],
                                     start_at="2026-11-10T00:00:00.000000+00:00", end_at=bounds["end_at"])
        self.assertEqual({r["id"] for r in first["records"] + next_page["records"]}, {ids[0], ids[2]})
        for changed in ({"viewed": False}, {"min_encounters": 3}, {"max_encounters": 3}, {"date_field": "created_at"},
                        {"start_at": "2026-11-09T00:00:00Z"}, {"end_at": "2026-11-12T00:00:00Z"}):
            with self.assertRaises(ValueError):
                self.store.query(cursor=first["next_cursor"], **{**bounds, "min_encounters": 2, "viewed": True, **changed})
        for invalid in ({"min_encounters": True}, {"max_encounters": 0}, {"min_encounters": "2"}, {"min_encounters": 9007199254740992},
                        {"min_encounters": 3, "max_encounters": 2}, {"viewed": 1}, {"date_field": "viewed_at"},
                        {"start_at": "2026-11-10T00:00:00-05:00"}, {"start_at": "2026-11-10"},
                        {"start_at": "2026-11-10T00:00:00.1234567Z"}, {"start_at": bounds["end_at"], "end_at": bounds["start_at"]}):
            with self.assertRaises(ValueError):
                self.store.query(**invalid)

    def test_record_view_is_idempotent_and_never_mutates_learning_records_or_versions(self):
        identifier = self.store.save("view-evidence-initial", [APPROACH])["results"][0]["id"]
        self.store.record_review(identifier, "view-evidence-review", Review(result="correct"))
        before, versions = self.store.get_point(identifier), self.store.versions()
        with self.store.connection() as db:
            evidence = {table: [tuple(row) for row in db.execute(f"SELECT * FROM {table}")] for table in (
                "knowledge", "encounters", "review_events", "memory_states", "save_requests", "review_requests")}
        self.assertEqual(self.store.record_view(identifier), {"status": "recorded", "record_id": identifier, "viewed": True})
        with self.store.connection() as db:
            viewed_at = db.execute("SELECT viewed_at FROM knowledge_views WHERE point_id = ?", (identifier,)).fetchone()[0]
        self.store.record_view(identifier)
        self.assertEqual(self.store.get_point(identifier), before)
        self.assertEqual(self.store.versions(), versions)
        with self.store.connection() as db:
            self.assertEqual(db.execute("SELECT viewed_at FROM knowledge_views WHERE point_id = ?", (identifier,)).fetchone()[0], viewed_at)
            self.assertEqual(evidence, {table: [tuple(row) for row in db.execute(f"SELECT * FROM {table}")] for table in evidence})
        self.assertEqual(self.store.record_view(identifier + 999), {"status": "not_found"})
        self.store.delete(identifier)
        with self.store.connection() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM knowledge_views").fetchone()[0], 0)

    def test_save_count_totals_cover_the_full_other_filter_scope_without_writes(self):
        points = [dict(APPROACH, title=f"count fixture {index}", scenes=["Count test"]) for index in range(75)]
        ids = []
        with patch("store.now", return_value="2026-11-10T00:00:00.000000+00:00"):
            for start in range(0, len(points), 20):
                ids.extend(row["id"] for row in self.store.save(f"count-seed-{start}", points[start:start + 20])["results"])
        with patch("store.now", return_value="2026-11-20T00:00:00.000000+00:00"):
            self.store.save("count-repeated", points[:12])
        for index, identifier in enumerate(ids):
            self.store.update(identifier, Patch(favorite=index % 2 == 0, status="mastered" if index % 3 == 0 else "new"))
        for identifier in ids[:15]:
            self.store.record_view(identifier)
        self.store.update(ids[0], Patch(examples=[{"text": "Straße"}, {"text": "STRASSE"}]))
        before, versions = self.store.query(limit=50), self.store.versions()
        self.assertEqual(len(before["records"]), 50)
        scope = {"keyword": "count fixture", "language": "en", "kind": "word", "scene": "Count test",
                 "status": "mastered", "favorite": True, "viewed": True}
        with patch.object(self.store, "query", side_effect=AssertionError("Counts must not sum paginated records")):
            self.assertEqual(self.store.save_counts(), {"total": 75, "once": 63, "repeated": 12})
            self.assertEqual(self.store.save_counts(**scope), {"total": 3, "once": 1, "repeated": 2})
            self.assertEqual(self.store.save_counts(**scope, needs_enrichment=True), {"total": 1, "once": 0, "repeated": 1})
            self.assertEqual(self.store.save_counts(start_at="2026-11-20T00:00:00Z", end_at="2026-11-21T00:00:00Z"),
                             {"total": 12, "once": 0, "repeated": 12})
            self.assertEqual(self.store.save_counts(date_field="created_at", start_at="2026-11-20T00:00:00Z"),
                             {"total": 0, "once": 0, "repeated": 0})
        for invalid in ({"min_encounters": 2}, {"max_encounters": None}, {"limit": 20}, {"offset": 0}, {"cursor": "opaque"},
                        {"favorite": "true"}, {"start_at": "2026-11-20T00:00:00-05:00"}):
            with self.assertRaises(ValueError):
                self.store.save_counts(**invalid)
        self.assertEqual(self.store.query(limit=50), before)
        self.assertEqual(self.store.versions(), versions)

    def test_pause_is_persistent_and_blocks_only_new_saves(self):
        self.assertEqual(self.store.recording(), {"enabled": True})
        self.store.recording(False)
        self.assertEqual(self.store.save("enable-test", [APPROACH])["status"], "paused")
        self.store.recording(True)
        other = Store(self.path)
        self.assertTrue(other.recording()["enabled"])
        self.assertEqual(other.save("enable-test", [APPROACH])["results"][0]["status"], "added")
        other.recording(False)
        self.assertFalse(self.store.recording()["enabled"])
        self.assertEqual(self.store.save("pause-test", [APPROACH])["status"], "paused")
        self.assertEqual(len(self.store.query()["records"]), 1)

    def test_dedupe_distinguishes_sense_new_encounter_and_retry(self):
        self.store.recording(True)
        first = self.store.save("first-save", [APPROACH])["results"][0]
        other = Store(self.path)
        repeated = dict(APPROACH, title=" ＡＰＰＲＯＡＣＨ ", sense_key=" Method ",
                        context="We need a fresh approach.")
        merged = other.save("new-encounter", [repeated])["results"][0]
        self.assertEqual(merged, dict(first, status="merged", encounter_count=2))
        retry = other.save("new-encounter", [repeated])
        self.assertTrue(retry["replayed"])
        self.assertEqual(retry["results"], [merged])
        self.assertEqual(other.save("new-encounter", [APPROACH])["error"], "request_id_conflict")
        second_sense = dict(APPROACH, sense_key="move closer", meaning="靠近")
        other.save("other-sense", [second_sense])
        rows = other.query(keyword="APPROACH")["records"]
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["encounter_count"], 3)
        self.assertIn(second_sense["meaning"], rows[0]["note"])
        self.assertEqual(rows[0]["context"], repeated["context"])
        self.assertGreater(rows[0]["last_seen_at"], rows[0]["created_at"])

    def test_partial_batch_and_duplicate_inside_batch(self):
        self.store.recording(True)
        items = [APPROACH, {"kind": "word"}, APPROACH, dict(APPROACH, language="en-US")]
        results = self.store.save("mixed-batch", items)["results"]
        self.assertEqual([r["status"] for r in results], ["added", "failed", "failed", "added"])
        self.assertEqual(results[2]["error"], "duplicate_in_batch")
        self.assertEqual(self.store.save("mixed-batch", items)["results"], results)
        self.assertEqual(self.store.query(language="en-us")["records"][0]["encounter_count"], 1)

    def test_storage_error_rolls_back_batch_and_receipt(self):
        self.store.recording(True)
        with self.store.connection(write=True) as db:
            db.execute("""CREATE TRIGGER injected_failure BEFORE INSERT ON knowledge
                          WHEN new.title = 'fail' BEGIN SELECT RAISE(ABORT, 'fail'); END""")
        items = [APPROACH, dict(APPROACH, title="fail")]
        with self.assertRaises(sqlite3.IntegrityError):
            self.store.save("atomic-test", items)
        self.assertEqual(self.store.query()["records"], [])
        with self.store.connection(write=True) as db:
            db.execute("DROP TRIGGER injected_failure")
        self.assertFalse(self.store.save("atomic-test", items)["replayed"])

    def test_concurrent_replays_count_once(self):
        self.store.recording(True)
        ids = ["same-request"] * 4 + [f"separate-{i}" for i in range(5)]
        with ThreadPoolExecutor(max_workers=6) as pool:
            results = list(pool.map(lambda key: Store(self.path).save(key, [APPROACH]), ids))
        self.assertEqual(sum(result["replayed"] for result in results), 3)
        self.assertEqual(self.store.query()["records"][0]["encounter_count"], 6)

    def test_filter_review_and_edit(self):
        self.store.recording(True)
        points = [APPROACH, dict(APPROACH, kind="grammar", title="in vs at", context="100%"),
                  dict(APPROACH, language="fr", title="bonjour", meaning="你好")]
        ids = [row["id"] for row in self.store.save("test-query", points)["results"]]
        self.assertEqual(self.store.query(keyword="_")["records"], [])
        self.assertEqual(self.store.query(keyword="%", kind="grammar")["records"][0]["id"], ids[1])
        self.assertEqual(self.store.query(language="fr")["records"][0]["id"], ids[2])
        self.assertEqual(self.store.query(limit=1, offset=1)["records"][0]["id"], ids[1])

        self.store.record_review(ids[0], "review-query", Review(result="correct"))
        updated = self.store.update(ids[0], Patch(status="new", meaning="办法", context=None))["record"]
        self.assertIsNone(updated["context"])
        self.assertEqual(updated["meaning"], "办法")
        self.assertEqual(updated["last_review_result"], "correct")
        self.assertTrue(updated["last_reviewed_at"])
        self.assertEqual(self.store.query(keyword="办法", status="new")["records"], [updated])
        self.assertEqual([r["id"] for r in self.store.review(language="en")["records"]],
                         [ids[1]])
        self.store.update(ids[1], Patch(status="mastered"))
        self.assertEqual(self.store.review(language="en")["records"], [])
        self.assertEqual(self.store.review(language="en", include_upcoming=True)["records"][0]["id"], ids[0])
        self.assertEqual(self.store.update(ids[0], Patch(title="strategy"))["status"], "updated")
        self.assertEqual(self.store.query(keyword="strategy")["records"][0]["id"], ids[0])

    def test_edit_conflict_and_delete_do_not_resurrect_on_retry(self):
        self.store.recording(True)
        points = [APPROACH, dict(APPROACH, title="strategy")]
        ids = [row["id"] for row in self.store.save("delete-test", points)["results"]]
        self.assertEqual(self.store.update(ids[1], Patch(title="Approach"))["error"],
                         "identity_conflict")
        self.assertEqual(self.store.delete(ids[0])["status"], "deleted")
        self.assertEqual(self.store.delete(ids[0])["status"], "not_found")
        self.assertEqual(self.store.update(ids[0], Patch(status="new"))["status"], "not_found")
        self.assertTrue(self.store.save("delete-test", points)["results"][0]["deleted"])
        self.assertEqual([r["id"] for r in self.store.query()["records"]], [ids[1]])
        recreated = self.store.save("fresh-after-delete", [APPROACH])["results"][0]
        self.assertGreater(recreated["id"], max(ids))

    def test_favorite_is_a_persistent_toggle_separate_from_learning_evidence(self):
        identifier = self.store.save("favorite-initial", [APPROACH])["results"][0]["id"]
        self.store.record_review(identifier, "favorite-review", Review(result="correct"))
        before = self.store.update(identifier, Patch(status="mastered"))["record"]
        self.assertIs(before["favorite"], False)
        with self.store.connection() as db:
            evidence = {table: [tuple(row) for row in db.execute(f"SELECT * FROM {table}")] for table in (
                "encounters", "review_events", "memory_states", "save_requests", "review_requests")}
        starred = self.store.update(identifier, Patch(favorite=True), before["revision"])["record"]
        self.assertIs(starred["favorite"], True)
        self.assertNotEqual(starred["revision"], before["revision"])
        self.assertEqual({key: value for key, value in starred.items() if key not in {"favorite", "revision"}},
                         {key: value for key, value in before.items() if key not in {"favorite", "revision"}})
        self.assertEqual(self.store.update(identifier, Patch(favorite=False), before["revision"])["error"], "edit_conflict")
        restarted = Store(self.path)
        self.assertIs(restarted.query()["records"][0]["favorite"], True)
        unstarred = restarted.update(identifier, Patch(favorite=False), starred["revision"])["record"]
        self.assertEqual(unstarred, before)
        with restarted.connection() as db:
            self.assertEqual(evidence, {table: [tuple(row) for row in db.execute(f"SELECT * FROM {table}")] for table in evidence})
        restarted.update(identifier, Patch(favorite=True))
        restarted.update(identifier, Patch(note="A manual note edit keeps the favorite."))
        restarted.save("favorite-new-encounter", [APPROACH])
        captured_again = restarted.get_point(identifier)["record"]
        self.assertIs(captured_again["favorite"], True)
        self.assertEqual(captured_again["encounter_count"], before["encounter_count"] + 1)
        self.assertEqual(captured_again["status"], "mastered")

    def test_existing_sqlite_records_gain_false_favorite_without_new_learning_evidence(self):
        identifier = self.store.save("favorite-old-row", [APPROACH])["results"][0]["id"]
        before = self.store.get_point(identifier)["record"]
        with self.store.connection(write=True) as db:
            db.execute("ALTER TABLE knowledge DROP COLUMN favorite")
        upgraded = Store(self.path)
        self.assertEqual(upgraded.get_point(identifier)["record"], before)
        self.assertIs(upgraded.get_point(identifier)["record"]["favorite"], False)
        with upgraded.connection() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM encounters").fetchone()[0], 1)
        self.assertEqual(Store(self.path).get_point(identifier)["record"], before)


class MCPTests(unittest.IsolatedAsyncioTestCase):
    async def call(self, session, name, arguments=None):
        result = await session.call_tool(name, arguments)
        self.assertFalse(result.isError, result.content)
        return result.structuredContent

    async def test_stdio_session_restart_and_review_lifecycle(self):
        with tempfile.TemporaryDirectory() as directory:
            params = StdioServerParameters(
                command=sys.executable,
                args=[str(APP / "release_runtime.py"), "serve", "--sandbox-root", directory],
                cwd=directory,
                env={**os.environ, "LANGUAGE_MEMORY_DB": str(Path(directory) / "mcp.sqlite3")},
            )
            async with stdio_client(params) as streams, ClientSession(*streams) as session:
                await session.initialize()
                tools = await session.list_tools()
                self.assertEqual({tool.name for tool in tools.tools}, {
                    "get_recording", "set_recording", "save_points", "capture_points", "capture_and_context", "find_points",
                    "review_queue", "update_point", "delete_point",
                    "get_settings", "update_settings", "open_memory_page", "list_languages", "list_scenes", "export_points",
                    "record_review", "get_point_history", "get_learning_profile", "update_learning_preferences",
                    "start_study", "get_study", "prepare_study_question", "submit_study_answer", "set_study_state",
                    "open_memory_app", "memory_app_request",
                })
                self.assertTrue((await self.call(session, "get_recording"))["enabled"])
                self.assertTrue((await self.call(session, "set_recording", {"enabled": True}))["enabled"])
                saved = await self.call(session, "save_points", {
                    "request_id": "mcp-encounter", "items": [APPROACH],
                })
                record_id = saved["results"][0]["id"]
                await self.call(session, "update_settings", {
                    "patch": {"ui_language": "ko"},
                })
                page = await self.call(session, "open_memory_page")
                with urlopen(page["url"]) as response:
                    self.assertIn("Sayrove", response.read().decode())
            async with stdio_client(params) as streams, ClientSession(*streams) as session:
                await session.initialize()
                settings = await self.call(session, "get_settings")
                self.assertEqual(settings["ui_language"], "ko")
                exported = await self.call(session, "export_points", {
                    "request": {"format": "json", "language": "en"},
                })
                self.assertEqual(exported["count"], 1)
                self.assertEqual(json.loads(Path(exported["path"]).read_bytes())["records"][0]["id"], record_id)
                merged = await self.call(session, "save_points", {
                    "request_id": "new-automatic-request", "items": [APPROACH],
                })
                self.assertEqual(merged["results"][0]["status"], "merged")
                self.assertEqual(merged["results"][0]["encounter_count"], 2)
                found = await self.call(session, "find_points", {"keyword": "approach", "language": "EN"})
                self.assertEqual(found["records"][0]["id"], record_id)
                queue = await self.call(session, "review_queue", {"kind": "word"})
                self.assertEqual(queue["records"][0]["id"], record_id)
                result = await self.call(session, "record_review", {
                    "record_id": record_id, "request_id": "mcp-review-once", "review": {"result": "correct"},
                })
                self.assertTrue(result["scheduled"])
                retry = await self.call(session, "record_review", {
                    "record_id": record_id, "request_id": "mcp-review-once", "review": {"result": "correct"},
                })
                self.assertTrue(retry["replayed"])
                history = await self.call(session, "get_point_history", {"record_id": record_id})
                self.assertEqual(len(history["reviews"]), 1)
                await self.call(session, "update_learning_preferences", {
                    "language": "en", "patch": {"explanation_language": "zh"},
                })
                profile = await self.call(session, "get_learning_profile", {"language": "en"})
                self.assertEqual(profile["rated_reviews"], 1)
                self.assertEqual(profile["preferences"][0]["preferences"]["explanation_language"], "zh")
                result = await self.call(session, "update_point", {
                    "record_id": record_id, "patch": {"status": "mastered"},
                })
                self.assertEqual(result["record"]["last_review_result"], "correct")
                self.assertEqual((await self.call(session, "review_queue"))["records"], [])
                self.assertEqual((await self.call(session, "delete_point", {
                    "record_id": record_id,
                }))["status"], "deleted")
                self.assertEqual((await self.call(session, "find_points"))["records"], [])
