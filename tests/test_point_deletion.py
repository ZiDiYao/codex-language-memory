import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from sqlalchemy import JSON, Column, MetaData, String, Table, select

from cloud.database import create_database, create_session_factory
from cloud.models import Base, Encounter, MemoryState, Point, PointScene, PointView, ReviewEvent, ReviewRequest, SaveRequest
from cloud.repository import Repository
from desktop_store import RoutingStore
from point_deletion import scrub_import_archive
from store import Patch, Review, Store
from study import StudySessions
from ui_state import HistoryViewState, HistoryViewUnavailable


POINT = {"kind": "word", "language": "en", "title": "delete fixture", "sense_key": "fixture",
         "meaning": "Isolated deletion fixture.", "explanation": "Only used by a temporary regression database.",
         "examples": [{"text": "Fixture example one."}, {"text": "Fixture example two."}], "scenes": ["Deletion fixture"]}


def archived():
    snapshot = {"schema_version": 1, "tables": {
        "knowledge": [{"id": 7, "title": "private deleted payload"}, {"id": 8, "title": "retained payload"}],
        "encounters": [{"id": 17, "record_id": 7, "context": "private context"}, {"id": 18, "record_id": 8}],
        "review_events": [{"id": 27, "record_id": 7, "answer": "private answer"}],
        "memory_states": [{"record_id": 7, "card": "private progress"}],
        "study_items": [{"session_id": "deleted", "record_id": 7, "prompt": "private prompt"},
                        {"session_id": "mixed", "record_id": 7}, {"session_id": "mixed", "record_id": 8}],
        "study_sessions": [{"id": "deleted"}, {"id": "mixed"}],
        "study_answers": [{"session_id": "deleted"}, {"session_id": "mixed"}],
        "export_receipts": [{"scope": json.dumps({"record_ids": [7]}), "data": "private receipt"},
                            {"scope": json.dumps({"record_ids": [8]}), "data": "retained receipt"}],
        "learner_preferences": [{"language": "en", "data": "retained preference"}],
    }}
    result = {"point_id_map": {"7": 70, "8": 80}, "encounter_id_map": {"17": 170, "18": 180},
              "review_id_map": {"27": 270}, "conflicts": [{"cloud_id": 70}, {"cloud_id": 80}]}
    return snapshot, result


class PointDeletionTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.path = Path(self.directory.name) / "fixture.sqlite3"
        self.store = Store(self.path)

    def test_delete_erases_payload_progress_views_and_only_matching_receipt_results(self):
        kept = {**POINT, "title": "retained fixture"}
        ids = [item["id"] for item in self.store.save("mixed-capture", [POINT, kept])["results"]]
        self.store.record_review(ids[0], "deleted-review", Review(result="incorrect", prompt="private prompt", answer="private answer"))
        self.store.record_review(ids[1], "retained-review", Review(result="correct"))
        self.store.update(ids[0], Patch(favorite=True, note="private note"))
        self.store.record_view(ids[0])
        self.store.export_receipt(json.dumps({"record_ids": ids}), {"format": "json", "count": 2})
        self.store.export_receipt("unrelated-scope", {"format": "json", "count": 1})
        kept_before = self.store.get_point(ids[1])
        self.assertEqual(self.store.delete(ids[0])["status"], "deleted")
        self.assertEqual(self.store.get_point(ids[0])["status"], "not_found")
        self.assertEqual(self.store.get_point(ids[1]), kept_before)
        with self.store.connection() as db:
            for table, column in (("encounters", "record_id"), ("review_events", "record_id"),
                                  ("memory_states", "record_id"), ("knowledge_views", "point_id"), ("merged_words", "record_id")):
                self.assertEqual(db.execute(f"SELECT COUNT(*) FROM {table} WHERE {column}=?", (ids[0],)).fetchone()[0], 0)
            receipts = json.loads(db.execute("SELECT results FROM save_requests WHERE request_id='mixed-capture'").fetchone()[0])
            self.assertEqual(receipts[0], {"index": 0, "status": "deleted", "deleted": True})
            self.assertEqual(receipts[1]["id"], ids[1])
            review = json.loads(db.execute("SELECT result FROM review_requests WHERE request_id='deleted-review'").fetchone()[0])
            self.assertEqual(review, {"status": "deleted", "deleted": True})
            self.assertEqual(db.execute("SELECT COUNT(*) FROM export_receipts").fetchone()[0], 1)
        replay = self.store.save("mixed-capture", [POINT, kept])
        self.assertTrue(replay["replayed"])
        self.assertTrue(replay["results"][0]["deleted"])
        self.assertEqual(len(self.store.query()["records"]), 1)
        self.assertEqual(self.store.record_review(ids[0], "deleted-review", Review(result="incorrect", prompt="private prompt", answer="private answer")),
                         {"status": "deleted", "deleted": True, "replayed": True})

    def test_deleted_pending_study_item_cannot_apply_its_answer_to_the_next_word(self):
        ids = [item["id"] for item in self.store.save("study-points", [POINT, {**POINT, "title": "other study fixture"}])["results"]]
        study = StudySessions(self.store)
        session = study.start("mixed-round", language="en", limit=2)["session"]
        current = session["current"]["record"]
        prepared = study.prepare(session["id"], session["version"], current["id"], current["revision"], "private pending prompt")["session"]
        self.store.delete(current["id"])
        restored = study.get(session["id"])["session"]
        self.assertGreater(restored["version"], prepared["version"])
        self.assertNotEqual(restored["current"]["record"]["id"], current["id"])
        self.assertEqual(study.answer(session["id"], prepared["version"], "stale-answer", Review(result="correct", answer="private answer"))["error"], "version_conflict")
        self.store.delete(restored["current"]["record"]["id"])
        self.assertEqual(study.get(session["id"])["status"], "not_found")

    def test_stored_positions_prune_only_selected_id_and_preserve_query_and_other_account(self):
        point = self.store.save("position-point", [POINT])["results"][0]["id"]
        view = {"anchor_id": point, "anchor_top": 25, "scroll_y": 100, "loaded_count": 20,
                "expanded_ids": [point, point + 1], "latest_point_id": point + 2}
        self.store.history_view_write("saved", {"language": "en", "keyword": POINT["title"]}, view)
        self.store.delete(point)
        saved = self.store.history_view_read()
        self.assertEqual(saved["filters"]["keyword"], POINT["title"])
        self.assertEqual(saved["view"]["expanded_ids"], [point + 1])
        self.assertIsNone(saved["view"]["anchor_id"])
        state = HistoryViewState(self.path.with_suffix(".private-state"))
        state.write("cloud:2", {"filter_key": "all", "filters": {"language": "en"}, "view": view})
        before = state.path.read_bytes()
        state.forget_record("cloud:1", point)
        self.assertEqual(state.path.read_bytes(), before)

    def test_import_archive_scrubbing_is_exact_id_scoped_and_keeps_unrelated_rows(self):
        snapshot, result = archived()
        original = json.dumps([snapshot, result], sort_keys=True)
        cleaned, receipt = scrub_import_archive(snapshot, result, 70)
        self.assertEqual(json.dumps([snapshot, result], sort_keys=True), original)
        self.assertNotIn("private", json.dumps(cleaned))
        self.assertEqual(cleaned["tables"]["knowledge"], [{"id": 8, "title": "retained payload"}])
        self.assertEqual(receipt["point_id_map"], {"8": 80})
        self.assertEqual(receipt["encounter_id_map"], {"18": 180})
        self.assertEqual(receipt["review_id_map"], {})
        self.assertEqual(cleaned["tables"]["study_sessions"], [{"id": "mixed"}])
        self.assertIsNone(scrub_import_archive(snapshot, result, 999))

    def test_sidecar_write_failure_happens_before_word_deletion_and_can_retry(self):
        identifier = self.store.save("sidecar-point", [POINT])["results"][0]["id"]
        view = {"anchor_id": identifier, "anchor_top": 0, "scroll_y": 0, "loaded_count": 20,
                "expanded_ids": [identifier], "latest_point_id": identifier}
        self.store.history_view_write("all", {"language": "en"}, view)
        before = self.store.get_point(identifier)
        with patch("ui_state.os.replace", side_effect=PermissionError("fixture I/O error")):
            with self.assertRaises(HistoryViewUnavailable):
                self.store.delete(identifier)
        self.assertEqual(self.store.get_point(identifier), before)
        self.assertEqual(self.store.delete(identifier)["status"], "deleted")

    def test_repeat_delete_scrubs_payload_receipts_left_by_an_older_delete(self):
        identifier = self.store.save("older-capture", [POINT])["results"][0]["id"]
        self.store.record_review(identifier, "older-review", Review(result="correct", answer="private answer"))
        with self.store.connection(write=True) as db:
            db.execute("DELETE FROM knowledge WHERE id=?", (identifier,))
        self.assertEqual(self.store.delete(identifier)["status"], "not_found")
        with self.store.connection() as db:
            capture = json.loads(db.execute("SELECT results FROM save_requests WHERE request_id='older-capture'").fetchone()[0])
            review = json.loads(db.execute("SELECT result FROM review_requests WHERE request_id='older-review'").fetchone()[0])
        self.assertEqual(capture, [{"index": 0, "status": "deleted", "deleted": True}])
        self.assertEqual(review, {"status": "deleted", "deleted": True})
        self.assertTrue(self.store.save("older-capture", [POINT])["results"][0]["deleted"])
        self.assertEqual(self.store.query()["records"], [])

    def test_cloud_sidecar_failure_never_sends_remote_delete(self):
        calls = []
        account = SimpleNamespace(state=SimpleNamespace(path=Path(self.directory.name) / "account.json"),
                                  status=lambda: {"mode": "cloud", "state": "connected", "epoch": 7},
                                  call_tool=lambda name, arguments, expected_epoch: calls.append((name, arguments)) or {"status": "deleted", "id": 1})
        store = RoutingStore(None, account)
        store.history_view_write("all", {"language": "en"}, {"anchor_id": 1, "anchor_top": 0,
            "scroll_y": 0, "loaded_count": 20, "expanded_ids": [1], "latest_point_id": 1})
        with patch("ui_state.os.replace", side_effect=PermissionError("fixture I/O error")):
            with self.assertRaises(HistoryViewUnavailable):
                store.delete(1)
        self.assertEqual(calls, [])
        self.assertEqual(store.delete(1)["status"], "deleted")
        self.assertEqual(calls, [("delete_point", {"record_id": 1})])


class CloudPointDeletionTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.engine = create_database("sqlite:///" + str(Path(self.directory.name) / "cloud.sqlite3"), allow_sqlite=True)
        self.addCleanup(self.engine.dispose)
        Base.metadata.create_all(self.engine)
        self.factory = create_session_factory(self.engine)
        self.repo = Repository(self.factory, SimpleNamespace(issuer="https://fixture.invalid", subject="alice"))
        self.other = Repository(self.factory, SimpleNamespace(issuer="https://fixture.invalid", subject="bob"))

    def test_cloud_delete_is_tenant_scoped_and_clears_receipt_progress(self):
        deleted = self.repo.save("capture-request", [POINT])["results"][0]["id"]
        other = self.other.save("capture-request", [POINT])["results"][0]["id"]
        self.repo.record_review(deleted, "review-request", Review(result="correct", answer="private answer"))
        self.other.record_review(other, "review-request", Review(result="correct"))
        self.repo.record_view(deleted)
        self.assertEqual(self.other.delete(deleted)["status"], "not_found")
        kept = self.other.get_point(other)
        self.repo.delete(deleted)
        self.assertEqual(self.other.get_point(other), kept)
        with self.factory() as session:
            for model in (Encounter, ReviewEvent, MemoryState, PointScene, PointView):
                self.assertEqual(list(session.scalars(select(model).where(model.tenant_id == self.repo.tenant_id))), [])
            capture = session.get(SaveRequest, (self.repo.tenant_id, "capture-request"))
            review = session.get(ReviewRequest, (self.repo.tenant_id, "review-request"))
            self.assertEqual(capture.results, [{"index": 0, "status": "deleted", "deleted": True}])
            self.assertEqual(review.result, {"status": "deleted", "deleted": True})
        self.assertTrue(self.repo.save("capture-request", [POINT])["results"][0]["deleted"])

    def test_retained_python_repository_scrubs_node_import_extension_after_an_older_delete(self):
        identifier = self.repo.save("archive-point", [POINT])["results"][0]["id"]
        self.other.settings()
        table = Table("lm_desktop_imports", MetaData(), Column("tenant_id", String, primary_key=True),
                      Column("source_id", String, primary_key=True), Column("snapshot", JSON), Column("result", JSON))
        table.create(self.engine)
        snapshot, result = archived()
        result["point_id_map"]["7"] = identifier
        with self.factory.begin() as session:
            session.execute(table.insert(), [{"tenant_id": tenant, "source_id": "archive", "snapshot": snapshot, "result": result}
                                            for tenant in (self.repo.tenant_id, self.other.tenant_id)])
            session.execute(Point.__table__.delete().where(Point.tenant_id == self.repo.tenant_id, Point.id == identifier))
        self.assertEqual(self.repo.delete(identifier)["status"], "not_found")
        with self.factory() as session:
            own = session.execute(select(table).where(table.c.tenant_id == self.repo.tenant_id)).mappings().one()
            other = session.execute(select(table).where(table.c.tenant_id == self.other.tenant_id)).mappings().one()
            self.assertNotIn("private", json.dumps(own["snapshot"]))
            self.assertEqual(other["snapshot"], snapshot)
