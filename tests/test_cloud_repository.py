"""Run against isolated SQLite files, or TEST_DATABASE_URL for real PostgreSQL."""

import copy
import importlib.util
import os
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4
from unittest.mock import patch

from sqlalchemy import delete, func, select, text
from sqlalchemy.exc import IntegrityError
from alembic.migration import MigrationContext
from alembic.operations import Operations

from cloud.database import create_database, create_session_factory
from cloud.models import (Base, Encounter, MemoryState, Point, PointScene, PointView, ReviewEvent,
                          ReviewRequest, SaveRequest, Tenant)
from cloud.repository import Repository, tenant_identity
from store import Patch, Review, SettingsPatch


POINT = {
    "kind": "word", "language": "en", "title": "rinse", "sense_key": "wash",
    "meaning": "冲洗", "explanation": "Use rinse for cleaning something with water.",
    "examples": [{"text": "Rinse the cup.", "translation": "冲洗杯子。"},
                 {"text": "Rinse your mouth.", "translation": "漱口。"}],
    "scenes": ["Cleaning & hygiene", "At home"],
}


class CloudRepositoryTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        url = os.environ.get("TEST_DATABASE_URL") or "sqlite:///" + str(Path(self.directory.name) / "cloud.sqlite3")
        self.engine = create_database(url, allow_sqlite=not bool(os.environ.get("TEST_DATABASE_URL")))
        self.addCleanup(self.engine.dispose)
        Base.metadata.create_all(self.engine)
        self.factory = create_session_factory(self.engine)
        suffix = uuid4().hex
        self.alice = SimpleNamespace(issuer="https://trusted.example/", subject="alice-" + suffix)
        self.bob = SimpleNamespace(issuer="https://trusted.example/", subject="bob-" + suffix)
        self.other_issuer = SimpleNamespace(issuer="https://another.example/", subject=self.alice.subject)
        self.repo = Repository(self.factory, self.alice)
        self.other = Repository(self.factory, self.bob)
        self.addCleanup(self.clean_tenants)

    def clean_tenants(self):
        with self.factory.begin() as session:
            session.execute(delete(Tenant).where(Tenant.id.in_([
                tenant_identity(principal)[0] for principal in (self.alice, self.bob, self.other_issuer)])))

    def save(self, repo=None, request_id=None, **kwargs):
        repo = repo or self.repo
        response = repo.save(request_id or "save-" + uuid4().hex, [dict(POINT, **kwargs)])
        self.assertEqual(response["results"][0]["status"], "added", response)
        return response["results"][0]["id"]

    def test_latest_point_watermark_ignores_other_tenants_and_note_edits(self):
        self.assertEqual(self.repo.versions()["latest_point_id"], 0)
        own_id = self.save(request_id="watermark-own")
        other_id = self.save(self.other, request_id="watermark-other")
        self.assertNotEqual(own_id, other_id)
        self.assertEqual(self.repo.versions()["latest_point_id"], own_id)
        self.assertEqual(self.other.versions()["latest_point_id"], other_id)
        self.repo.update(own_id, Patch(note="fixture-only note edit"))
        self.assertEqual(self.repo.versions()["latest_point_id"], own_id)
        self.repo.delete(own_id)
        self.assertEqual(self.repo.versions()["latest_point_id"], 0)

    def test_favorite_changes_no_learning_evidence_and_survives_recapture(self):
        identifier = self.save(request_id="favorite-initial")
        self.repo.record_review(identifier, "favorite-review", Review(result="correct"))
        before = self.repo.update(identifier, Patch(status="mastered"))["record"]
        self.assertIs(before["favorite"], False)
        with self.factory() as session:
            counts = {model: session.scalar(select(func.count()).select_from(model).where(model.tenant_id == self.repo.tenant_id))
                      for model in (Encounter, ReviewEvent, MemoryState, SaveRequest)}
        starred = self.repo.update(identifier, Patch(favorite=True), before["revision"])["record"]
        self.assertIs(starred["favorite"], True)
        self.assertNotEqual(starred["revision"], before["revision"])
        self.assertEqual({key: value for key, value in starred.items() if key not in {"favorite", "revision"}},
                         {key: value for key, value in before.items() if key not in {"favorite", "revision"}})
        self.assertEqual(self.repo.update(identifier, Patch(favorite=False), before["revision"])["error"], "edit_conflict")
        self.assertEqual(self.other.update(identifier, Patch(favorite=False))["status"], "not_found")
        reopened = Repository(self.factory, self.alice)
        self.assertIs(reopened.query()["records"][0]["favorite"], True)
        self.assertEqual(reopened.update(identifier, Patch(favorite=False), starred["revision"])["record"], before)
        with self.factory() as session:
            self.assertEqual(counts, {model: session.scalar(select(func.count()).select_from(model).where(model.tenant_id == self.repo.tenant_id))
                                     for model in counts})
        reopened.update(identifier, Patch(favorite=True))
        reopened.update(identifier, Patch(note="Manual edits keep independent favorites."))
        reopened.save("favorite-new-encounter", [POINT])
        captured_again = reopened.get_point(identifier)["record"]
        self.assertIs(captured_again["favorite"], True)
        self.assertEqual(captured_again["encounter_count"], before["encounter_count"] + 1)
        self.assertEqual(captured_again["status"], "mastered")

    def test_favorite_filters_combine_with_mastery_and_isolate_cursors(self):
        identifiers = []
        for index, title in enumerate(("saved new", "saved mastered", "plain new", "saved regional")):
            identifier = self.save(request_id=f"saved-filter-{index}", title=title,
                                   language="en-us" if index == 3 else "en", scenes=["Work"])
            identifiers.append(identifier)
            self.repo.update(identifier, Patch(favorite=index != 2, status="mastered" if index == 1 else "new"))
        before = self.repo.versions()
        self.assertEqual({r["id"] for r in self.repo.query(favorite=True)["records"]}, {identifiers[0], identifiers[1], identifiers[3]})
        self.assertEqual([r["id"] for r in self.repo.query(favorite=False)["records"]], [identifiers[2]])
        self.assertEqual(len(self.repo.query(favorite=None)["records"]), 4)
        self.assertEqual([r["id"] for r in self.repo.query(favorite=True, status="mastered")["records"]], [identifiers[1]])
        self.assertEqual({r["id"] for r in self.repo.query(favorite=True, language="en", kind="word", scene="Work")["records"]}, set(identifiers[:2]))
        self.assertEqual(self.other.query(favorite=True)["records"], [])
        first = self.repo.query(favorite=True, limit=1)
        seen, page = [], first
        while True:
            seen.extend(r["id"] for r in page["records"])
            if not page["next_cursor"]:
                break
            page = self.repo.query(favorite=True, limit=1, cursor=page["next_cursor"])
        self.assertEqual(set(seen), {identifiers[0], identifiers[1], identifiers[3]})
        for favorite in (False, None):
            with self.assertRaises(ValueError):
                self.repo.query(favorite=favorite, cursor=first["next_cursor"])
        for invalid in (1, 0, "true", []):
            with self.assertRaises(ValueError):
                self.repo.query(favorite=invalid)
        self.assertEqual(self.repo.versions(), before)
        self.assertTrue(all(r["encounter_count"] == 1 for r in self.repo.query()["records"]))

    def test_advanced_filters_keep_exact_utc_count_and_view_scopes(self):
        def save_at(index, timestamp, request):
            with patch("cloud.repository.instant", return_value=datetime.fromisoformat(timestamp)):
                return self.repo.save(request, [dict(POINT, title=f"advanced {index}")])["results"][0]["id"]
        timestamps = ["2026-11-01T00:00:00.000000+00:00", "2026-11-05T00:00:00.000000+00:00",
                      "2026-11-10T00:00:00.000001+00:00", "2026-11-11T00:00:00.000000+00:00"]
        ids = [save_at(index, timestamp, f"advanced-seed-{index}") for index, timestamp in enumerate(timestamps)]
        save_at(0, "2026-11-10T00:00:00.000000+00:00", "advanced-repeat-a")
        save_at(2, timestamps[2], "advanced-repeat-c1")
        save_at(2, timestamps[2], "advanced-repeat-c2")
        self.repo.update(ids[0], Patch(favorite=True))
        self.repo.update(ids[1], Patch(favorite=True, status="mastered"))
        self.repo.record_view(ids[0])
        self.repo.record_view(ids[2])
        bounds = {"start_at": "2026-11-10T00:00:00Z", "end_at": "2026-11-11T00:00:00Z"}
        found = lambda **filters: {record["id"] for record in self.repo.query(**filters)["records"]}
        self.assertEqual(found(**bounds), {ids[0], ids[2]})
        self.assertEqual(found(date_field="created_at", **bounds), {ids[2]})
        self.assertEqual(found(start_at=bounds["start_at"], end_at="2026-11-10T00:00:00.000001Z"), {ids[0]})
        self.assertEqual(found(min_encounters=2, max_encounters=2), {ids[0]})
        self.assertEqual(found(viewed=True), {ids[0], ids[2]})
        self.assertEqual(found(viewed=False), {ids[1], ids[3]})
        self.assertEqual(found(favorite=True, viewed=True, min_encounters=2, **bounds), {ids[0]})
        self.assertEqual(found(min_encounters=9007199254740991), set())
        first = self.repo.query(limit=1, min_encounters=2, viewed=True, **bounds)
        following = self.repo.query(limit=1, min_encounters=2, viewed=True, cursor=first["next_cursor"],
                                    start_at="2026-11-10T00:00:00.000000+00:00", end_at=bounds["end_at"])
        self.assertEqual({r["id"] for r in first["records"] + following["records"]}, {ids[0], ids[2]})
        for changed in ({"viewed": False}, {"min_encounters": 3}, {"max_encounters": 3}, {"date_field": "created_at"},
                        {"start_at": "2026-11-09T00:00:00Z"}, {"end_at": "2026-11-12T00:00:00Z"}):
            with self.assertRaises(ValueError):
                self.repo.query(cursor=first["next_cursor"], **{**bounds, "min_encounters": 2, "viewed": True, **changed})
        for invalid in ({"min_encounters": True}, {"max_encounters": 0}, {"min_encounters": "2"}, {"min_encounters": 9007199254740992},
                        {"min_encounters": 3, "max_encounters": 2}, {"viewed": 1}, {"date_field": "viewed_at"},
                        {"start_at": "2026-11-10T00:00:00-05:00"}, {"start_at": "2026-11-10"},
                        {"start_at": "2026-11-10T00:00:00.1234567Z"}, {"start_at": bounds["end_at"], "end_at": bounds["start_at"]}):
            with self.assertRaises(ValueError):
                self.repo.query(**invalid)

    def test_first_view_is_idempotent_tenant_scoped_and_separate_from_learning_evidence(self):
        identifier = self.save(request_id="first-view-initial")
        self.repo.record_review(identifier, "first-view-review", Review(result="correct"))
        before, versions = self.repo.get_point(identifier), self.repo.versions()
        def evidence():
            with self.factory() as session:
                return {model.__tablename__: [tuple(getattr(row, column.name) for column in model.__table__.columns)
                    for row in session.scalars(select(model).where(model.tenant_id == self.repo.tenant_id))]
                    for model in (Point, Encounter, ReviewEvent, MemoryState, SaveRequest, ReviewRequest)}
        previous = evidence()
        self.assertEqual(self.repo.record_view(identifier), {"status": "recorded", "record_id": identifier, "viewed": True})
        with self.factory() as session:
            viewed_at = session.get(PointView, (self.repo.tenant_id, identifier)).viewed_at
        with ThreadPoolExecutor(max_workers=4) as workers:
            results = list(workers.map(lambda _: self.repo.record_view(identifier), range(4)))
        self.assertTrue(all(result["viewed"] for result in results))
        self.assertEqual(self.repo.get_point(identifier), before)
        self.assertEqual(self.repo.versions(), versions)
        self.assertEqual(evidence(), previous)
        self.assertEqual(self.other.record_view(identifier), {"status": "not_found"})
        self.assertEqual(self.repo.record_view(identifier + 1000000), {"status": "not_found"})
        with self.factory() as session:
            self.assertEqual(session.get(PointView, (self.repo.tenant_id, identifier)).viewed_at, viewed_at)
            self.assertEqual(session.scalar(select(func.count()).select_from(PointView).where(PointView.tenant_id == self.repo.tenant_id)), 1)
        self.repo.delete(identifier)
        with self.factory() as session:
            self.assertIsNone(session.get(PointView, (self.repo.tenant_id, identifier)))

    def test_save_counts_aggregate_all_matching_records_without_learning_writes(self):
        points = [dict(POINT, title=f"count fixture {index}", scenes=["Count test"]) for index in range(75)]
        ids = []
        with patch("cloud.repository.instant", return_value=datetime.fromisoformat("2026-11-10T00:00:00+00:00")):
            for start in range(0, len(points), 20):
                ids.extend(row["id"] for row in self.repo.save(f"count-seed-{start}", points[start:start + 20])["results"])
        with patch("cloud.repository.instant", return_value=datetime.fromisoformat("2026-11-20T00:00:00+00:00")):
            self.repo.save("count-repeated", points[:12])
        for index, identifier in enumerate(ids):
            self.repo.update(identifier, Patch(favorite=index % 2 == 0, status="mastered" if index % 3 == 0 else "new"))
        for identifier in ids[:15]:
            self.repo.record_view(identifier)
        self.repo.update(ids[0], Patch(examples=[{"text": "Straße"}, {"text": "STRASSE"}]))
        before, versions = self.repo.query(limit=50), self.repo.versions()
        self.assertEqual(len(before["records"]), 50)
        scope = {"keyword": "count fixture", "language": "en", "kind": "word", "scene": "Count test",
                 "status": "mastered", "favorite": True, "viewed": True}
        with patch.object(self.repo, "query", side_effect=AssertionError("Counts must not sum paginated records")):
            self.assertEqual(self.repo.save_counts(), {"total": 75, "once": 63, "repeated": 12})
            self.assertEqual(self.repo.save_counts(**scope), {"total": 3, "once": 1, "repeated": 2})
            self.assertEqual(self.repo.save_counts(**scope, needs_enrichment=True), {"total": 1, "once": 0, "repeated": 1})
            self.assertEqual(self.repo.save_counts(start_at="2026-11-20T00:00:00Z", end_at="2026-11-21T00:00:00Z"),
                             {"total": 12, "once": 0, "repeated": 12})
            self.assertEqual(self.repo.save_counts(date_field="created_at", start_at="2026-11-20T00:00:00Z"),
                             {"total": 0, "once": 0, "repeated": 0})
        self.assertEqual(self.other.save_counts(), {"total": 0, "once": 0, "repeated": 0})
        self.assertEqual(self.other.save_counts(needs_enrichment=True), {"total": 0, "once": 0, "repeated": 0})
        with self.factory() as session:
            self.assertIsNone(session.get(Tenant, self.other.tenant_id), "A count read must not create an empty tenant")
        for invalid in ({"min_encounters": 2}, {"max_encounters": None}, {"limit": 20}, {"offset": 0}, {"cursor": "opaque"},
                        {"favorite": "true"}, {"start_at": "2026-11-20T00:00:00-05:00"}):
            with self.assertRaises(ValueError):
                self.repo.save_counts(**invalid)
        self.assertEqual(self.repo.query(limit=50), before)
        self.assertEqual(self.repo.versions(), versions)

    def test_principal_isolation_covers_every_read_write_and_receipt(self):
        identifier = self.save(request_id="same-request")
        self.assertEqual(self.other.query()["records"], [])
        self.assertEqual(self.other.scenes()["total"], 0)
        self.assertEqual(self.other.languages()["counts"], {})
        self.assertEqual(self.other.get_point(identifier)["status"], "not_found")
        self.assertEqual(self.other.update(identifier, Patch(note="stolen"))["status"], "not_found")
        self.assertEqual(self.other.delete(identifier)["status"], "not_found")
        self.assertEqual(self.other.record_review(identifier, "same-review", Review(result="correct"))["status"], "not_found")
        self.assertEqual(self.other.review()["records"], [])
        self.assertEqual(Repository(self.factory, self.other_issuer).query()["records"], [])
        forged = Repository(self.factory, {"issuer": self.bob.issuer, "subject": self.bob.subject, "user_id": self.repo.tenant_id})
        self.assertEqual(forged.query()["records"], [])
        other_id = self.save(self.other, request_id="same-request")
        self.assertNotEqual(other_id, identifier)
        self.other.settings(SettingsPatch(enabled=False, first_language="fr"))
        self.assertTrue(self.repo.settings()["enabled"])
        self.assertIsNone(self.repo.settings()["first_language"])

    def test_idempotent_save_and_word_meanings_preserve_note_and_encounter(self):
        first = copy.deepcopy(POINT)
        second = dict(POINT, sense_key="rinse food", meaning="冲掉食物表面的杂质", context="Rinse the rice.", scenes=["Cooking"])
        batch = [first, second]
        response = self.repo.save("two-meanings", batch)
        self.assertEqual([result["status"] for result in response["results"]], ["added", "merged"])
        identifier = response["results"][0]["id"]
        self.assertEqual(response["results"][1]["encounter_count"], 1)
        point = self.repo.get_point(identifier)["record"]
        self.assertEqual(len(point["additional_senses"]), 1)
        self.assertEqual(point["scenes"], ["Cleaning & hygiene", "At home", "Cooking"])
        with self.factory() as session:
            self.assertEqual(session.scalar(select(func.count()).select_from(Encounter).where(Encounter.tenant_id == self.repo.tenant_id)), 1)
        replay = self.repo.save("two-meanings", batch)
        self.assertTrue(replay["replayed"])
        self.assertEqual(replay["results"], response["results"])
        self.assertEqual(self.repo.save("two-meanings", [first])["error"], "request_id_conflict")
        self.repo.update(identifier, Patch(note="rinse\nMy edited note"))
        self.repo.save("later-encounter", [dict(POINT, context="Rinse your hands.")])
        current = self.repo.get_point(identifier)["record"]
        self.assertEqual(current["note"], "rinse\nMy edited note")
        self.assertEqual(current["encounter_count"], 2)
        self.repo.delete(identifier)
        self.assertTrue(self.repo.save("two-meanings", batch)["results"][0]["deleted"])
        self.assertEqual(self.repo.query()["records"], [])

    def test_paused_capture_and_kind_restrictions_remain_tenant_local(self):
        self.repo.settings(SettingsPatch(enabled=False))
        self.assertEqual(self.repo.save("paused-save", [POINT], "explicit")["status"], "paused")
        self.repo.settings(SettingsPatch(enabled=True, enabled_types=["grammar"]))
        self.assertEqual(self.repo.save("only-grammar", [POINT], "explicit")["results"][0]["reason"], "type_disabled")
        self.assertEqual(self.repo.query()["records"], [])
        self.assertTrue(self.other.settings()["enabled"])
        self.assertEqual(self.repo.versions()["preferences"], 2)

    def test_scenes_cross_types_and_filter_language_variants_with_unicode_keys(self):
        identifier = self.save()
        expression = self.save(kind="expression", title="wash your hands", scenes=["Cleaning & hygiene"])
        regional = self.save(language="en-CA", title="wipe", scenes=["Cleaning & hygiene"])
        self.save(language="fr", title="rincer", scenes=["Cleaning & hygiene"])
        self.assertEqual({p["id"] for p in self.repo.query(scene="cleaning & hygiene", language="en")["records"]}, {identifier, expression})
        self.assertEqual({p["id"] for p in self.repo.query(scene="Cleaning & hygiene", language="en", kind="word", include_variants=True)["records"]}, {identifier, regional})
        scenes = self.repo.scenes(language="en")
        self.assertEqual(scenes["total"], 2)
        self.assertEqual(sum(s["count"] for s in scenes["scenes"]), 3)
        long_label = "ß" * 80
        unicode_id = self.save(title="Unicode", sense_key="ß" * 150, scenes=[long_label])
        self.assertEqual(self.repo.query(scene="ss" * 80)["records"][0]["id"], unicode_id)
        self.assertEqual(self.repo.get_point(unicode_id)["record"]["sense_key"], "ss" * 150)

    def test_revision_checks_identity_conflict_and_manual_scenes_are_atomic(self):
        identifier = self.save()
        revision = self.repo.get_point(identifier)["record"]["revision"]
        changed = self.repo.update(identifier, Patch(scenes=["At home"]), revision)
        self.assertEqual(changed["status"], "updated")
        stale = self.repo.update(identifier, Patch(scenes=["Kitchen"], note="lost edit"), revision)
        self.assertEqual(stale["error"], "edit_conflict")
        self.repo.save("encounter-after-edit", [POINT])
        self.assertEqual(self.repo.get_point(identifier)["record"]["scenes"], ["At home"])
        self.repo.update(identifier, Patch(scenes=[]))
        self.repo.save("after-clear-scenes", [POINT])
        self.assertEqual(self.repo.get_point(identifier)["record"]["scenes"], [])
        conflict_id = self.save(title="wipe")
        result = self.repo.update(conflict_id, Patch(title="rinse", scenes=["Other"]))
        self.assertEqual(result["error"], "identity_conflict")
        self.assertEqual(self.repo.get_point(conflict_id)["record"]["title"], "wipe")

    def test_real_reviews_are_idempotent_and_leave_mastery_user_controlled(self):
        identifier = self.save()
        self.repo.save("repeat-before-review", [POINT])
        assisted = self.repo.record_review(identifier, "assisted-review", Review(result="correct", assisted=True, answer="rinse"))
        self.assertFalse(assisted["scheduled"])
        self.assertEqual(self.repo.get_point(identifier)["record"]["repeat_priority"], 1)
        partial = self.repo.record_review(identifier, "partial-review", Review(result="partial", answer="wash"))
        self.assertEqual(partial["rating"], 1)
        review = Review(result="correct", answer="rinse", effort="easy")
        result = self.repo.record_review(identifier, "correct-review", review)
        self.assertTrue(result["scheduled"])
        self.assertEqual(result["rating"], 4)
        replay = self.repo.record_review(identifier, "correct-review", review)
        self.assertTrue(replay["replayed"])
        self.assertEqual(replay["event_id"], result["event_id"])
        self.assertEqual(replay["memory"]["rated_reviews"], 2)
        self.assertEqual(self.repo.get_point(identifier)["record"]["status"], "new")
        self.assertEqual(self.repo.get_point(identifier)["record"]["repeat_priority"], 0)
        self.repo.update(identifier, Patch(status="mastered"))
        self.repo.record_review(identifier, "incorrect-after-mastered", Review(result="incorrect", answer="?"))
        self.assertEqual(self.repo.get_point(identifier)["record"]["status"], "mastered")
        self.assertEqual(self.repo.review(include_upcoming=True)["records"], [])
        self.repo.delete(identifier)
        self.assertTrue(self.repo.record_review(identifier, "correct-review", review)["deleted"])
        with self.factory() as session:
            self.assertEqual(session.scalar(select(func.count()).select_from(ReviewEvent).where(ReviewEvent.tenant_id == self.repo.tenant_id)), 0)
            self.assertEqual(session.scalar(select(func.count()).select_from(MemoryState).where(MemoryState.tenant_id == self.repo.tenant_id)), 0)

    def test_concurrent_identical_requests_apply_capture_and_review_once(self):
        with ThreadPoolExecutor(max_workers=6) as workers:
            results = list(workers.map(lambda _: self.repo.save("concurrent-save", [POINT]), range(6)))
        self.assertEqual(sum(not r["replayed"] for r in results), 1)
        identifier = results[0]["results"][0]["id"]
        with ThreadPoolExecutor(max_workers=6) as workers:
            reviews = list(workers.map(lambda _: self.repo.record_review(identifier, "concurrent-review", Review(result="correct", answer="rinse")), range(6)))
        self.assertEqual(sum(not r["replayed"] for r in reviews), 1)
        self.assertEqual(self.repo.get_point(identifier)["record"]["encounter_count"], 1)
        self.assertEqual(len({r["event_id"] for r in reviews}), 1)

    def test_relational_foreign_keys_reject_cross_tenant_scene_memberships(self):
        identifier = self.save()
        self.save(self.other, title="secret", scenes=["Private"])
        with self.assertRaises(IntegrityError), self.factory.begin() as session:
            session.add(PointScene(tenant_id=self.other.tenant_id, point_id=identifier, scene_key="private", position=0))
        self.assertEqual(self.repo.get_point(identifier)["record"]["scenes"], POINT["scenes"])

    def test_concurrent_tenants_can_reuse_request_ids_without_sharing_records(self):
        def save_for(repo):
            return repo.save("shared-concurrent-id", [POINT])
        with ThreadPoolExecutor(max_workers=4) as workers:
            results = list(workers.map(save_for, [self.repo, self.other, self.repo, self.other]))
        self.assertEqual(sum(not result["replayed"] for result in results), 2)
        mine = self.repo.query()["records"]
        theirs = self.other.query()["records"]
        self.assertEqual((len(mine), len(theirs)), (1, 1))
        self.assertNotEqual(mine[0]["id"], theirs[0]["id"])

    def test_postgres_invalid_unicode_rejects_one_item_without_losing_partial_batch(self):
        items = [dict(POINT, meaning="bad\x00text"), dict(POINT, title="bad-surrogate", meaning="bad\ud800text"), POINT]
        result = self.repo.save("invalid-text-batch", items)
        self.assertEqual([r["status"] for r in result["results"]], ["failed", "failed", "added"])
        self.assertTrue(self.repo.save("invalid-text-batch", items)["replayed"])
        identifier = result["results"][2]["id"]
        with self.assertRaises(ValueError):
            self.repo.update(identifier, Patch(note="bad\x00note"))
        with self.assertRaises(ValueError):
            self.repo.query(keyword="bad\x00query")

    def test_scoped_cursor_search_and_partial_batch_do_not_leak_or_drop_results(self):
        ids = [self.save(title=title) for title in ("rinse", "rinse off", "rinsing", "other")]
        first = self.repo.query(keyword="rinse", limit=1)
        self.assertEqual(first["records"][0]["id"], ids[0])
        seen = [ids[0]]
        cursor = first["next_cursor"]
        while cursor:
            page = self.repo.query(keyword="rinse", limit=1, cursor=cursor)
            seen.extend(point["id"] for point in page["records"])
            cursor = page["next_cursor"]
        # All fixture examples contain "rinse"; exact title still ranks first.
        self.assertEqual(set(seen), set(ids))
        with self.assertRaises(ValueError):
            self.other.query(keyword="rinse", limit=1, cursor=first["next_cursor"])
        with self.assertRaises(ValueError):
            self.repo.query(cursor="malformed")
        result = self.repo.save("partial-batch", [{"kind": "word"}, dict(POINT, title="new item")])
        self.assertEqual([r["status"] for r in result["results"]], ["failed", "added"])

    def test_scene_overflow_is_atomic_and_scene_names_reuse_canonical_labels(self):
        identifier = self.save(scenes=[f"Scene {n}" for n in range(12)])
        before = self.repo.get_point(identifier)["record"]
        overflow = self.repo.save("overflow-scenes", [dict(POINT, scenes=["Another scene"])])
        self.assertEqual(overflow["results"][0]["error"], "scene_limit_exceeded")
        after = self.repo.get_point(identifier)["record"]
        self.assertEqual(after["encounter_count"], before["encounter_count"])
        self.assertEqual(after["scenes"], before["scenes"])
        second = self.save(title="wipe", scenes=["  SCENE   0  "])
        self.assertEqual(self.repo.get_point(second)["record"]["scenes"], ["Scene 0"])


class FavoriteMigrationTests(unittest.TestCase):
    def test_existing_rows_default_false_and_an_already_migrated_column_is_preserved(self):
        engine = create_database("sqlite://", allow_sqlite=True)
        self.addCleanup(engine.dispose)
        path = Path(__file__).resolve().parents[1] / "alembic/versions/0002_point_favorite.py"
        spec = importlib.util.spec_from_file_location("point_favorite_migration", path)
        migration = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(migration)
        with engine.begin() as connection:
            connection.execute(text("CREATE TABLE lm_points (id INTEGER PRIMARY KEY, encounter_count INTEGER NOT NULL, last_seen_at TEXT NOT NULL)"))
            connection.execute(text("INSERT INTO lm_points VALUES (1, 7, '2026-11-20T12:00:00Z')"))
            with Operations.context(MigrationContext.configure(connection)):
                migration.upgrade()
                row = connection.execute(text("SELECT * FROM lm_points")).mappings().one()
                self.assertFalse(row["favorite"])
                self.assertEqual((row["encounter_count"], row["last_seen_at"]), (7, "2026-11-20T12:00:00Z"))
                connection.execute(text("UPDATE lm_points SET favorite = TRUE WHERE id = 1"))
                migration.upgrade()
                self.assertTrue(connection.scalar(text("SELECT favorite FROM lm_points WHERE id = 1")))
                connection.execute(text("INSERT INTO lm_points (id, encounter_count, last_seen_at) VALUES (2, 1, '2026-11-21T12:00:00Z')"))
                self.assertFalse(connection.scalar(text("SELECT favorite FROM lm_points WHERE id = 2")))


class PointViewsMigrationTests(unittest.TestCase):
    def test_view_table_creation_is_repeatable_and_cascades_without_changing_points(self):
        engine = create_database("sqlite://", allow_sqlite=True)
        self.addCleanup(engine.dispose)
        path = Path(__file__).resolve().parents[1] / "alembic/versions/0003_point_views.py"
        spec = importlib.util.spec_from_file_location("point_views_migration", path)
        migration = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(migration)
        with engine.begin() as connection:
            connection.execute(text("CREATE TABLE lm_points (tenant_id TEXT NOT NULL, id INTEGER NOT NULL, encounter_count INTEGER NOT NULL, PRIMARY KEY (tenant_id, id))"))
            connection.execute(text("INSERT INTO lm_points VALUES ('fixture', 1, 7)"))
            with Operations.context(MigrationContext.configure(connection)):
                migration.upgrade()
                connection.execute(text("INSERT INTO lm_point_views (tenant_id, point_id) VALUES ('fixture', 1)"))
                viewed_at = connection.scalar(text("SELECT viewed_at FROM lm_point_views"))
                self.assertIsNotNone(viewed_at)
                migration.upgrade()
                self.assertEqual(connection.scalar(text("SELECT viewed_at FROM lm_point_views")), viewed_at)
                self.assertEqual(connection.scalar(text("SELECT encounter_count FROM lm_points")), 7)
                connection.execute(text("DELETE FROM lm_points WHERE tenant_id='fixture' AND id=1"))
                self.assertEqual(connection.scalar(text("SELECT COUNT(*) FROM lm_point_views")), 0)


if __name__ == "__main__":
    unittest.main()
