"""Validated page actions shared by the loopback server and native MCP App."""

from dataclasses import dataclass
from typing import Annotated, Callable

from pydantic import Field

from activity import ActivityEvents, ActivityScope
from exports import ExportSelection, export_history, preview_export
from desktop_actions import ACCOUNT_ACTIONS, account_action
from ui_state import HistoryViewRead, HistoryViewWrite
from quiz_models import QuizAbandon, QuizAnswer, QuizImage, QuizNext, QuizPreview, QuizRead, QuizStart
import speech
from store import (AdvancedFilters, Kind, Language, Patch, RecordId, Revision, SaveCountScope, SceneName, SettingsPatch,
                   Status, Store, StrictModel, Title)


class Query(AdvancedFilters):
    keyword: Title | None = None
    kind: Kind | None = None
    scene: SceneName | None = None
    language: Language | None = None
    status: Status | None = None
    favorite: bool | None = None
    limit: Annotated[int, Field(ge=1)] = 20
    offset: Annotated[int, Field(ge=0)] = 0
    include_variants: bool = False
    cursor: Annotated[str, Field(max_length=300)] | None = None
    needs_enrichment: bool = False


class PointUpdate(StrictModel):
    record_id: RecordId
    patch: Patch
    expected_revision: Revision | None = None


class PointReference(StrictModel):
    record_id: RecordId


class SceneScope(StrictModel):
    language: Language | None = None
    kind: Kind | None = None
    include_variants: bool = False


@dataclass(frozen=True)
class Action:
    arguments: type[StrictModel]
    execute: Callable

    def call(self, store, arguments):
        return self.execute(store, self.arguments.model_validate(arguments))


def _activity_call(store, name, *arguments, **keywords):
    operation = getattr(store, name, None)
    if not callable(operation):
        from desktop_store import CloudFeatureUnavailable
        raise CloudFeatureUnavailable("learning_activity")
    return operation(*arguments, **keywords)


def _quiz_call(store, name, request):
    operation = getattr(store, name, None)
    if not callable(operation):
        from desktop_store import CloudFeatureUnavailable
        raise CloudFeatureUnavailable("quiz")
    return operation(request.model_dump(mode="json", exclude_none=True))


def _feedback_contact(store):
    operation = getattr(store, "feedback_contact", None)
    if not callable(operation):
        from desktop_store import CloudFeatureUnavailable
        raise CloudFeatureUnavailable("feedback")
    return operation()


def _point_image(store, request):
    operation = getattr(store, "point_image", None)
    if not callable(operation):
        from desktop_store import CloudFeatureUnavailable
        raise CloudFeatureUnavailable("word_images")
    return operation(request.record_id)


# Keep the allowlist, argument schema and operation together. No arbitrary Store
# method names or paths from a client are ever executed.
ACTIONS = {
    "feedback/contact": Action(StrictModel, lambda store, _: _feedback_contact(store)),
    "quiz/preview": Action(QuizPreview, lambda store, request: _quiz_call(store, "quiz_preview", request)),
    "quiz/start": Action(QuizStart, lambda store, request: _quiz_call(store, "quiz_start", request)),
    "quiz/read": Action(QuizRead, lambda store, request: _quiz_call(store, "quiz_read", request)),
    "quiz/image": Action(QuizImage, lambda store, request: _quiz_call(store, "quiz_image", request)),
    "quiz/answer": Action(QuizAnswer, lambda store, request: _quiz_call(store, "quiz_answer", request)),
    "quiz/next": Action(QuizNext, lambda store, request: _quiz_call(store, "quiz_next", request)),
    "quiz/abandon": Action(QuizAbandon, lambda store, request: _quiz_call(store, "quiz_abandon", request)),
    "history/view/read": Action(HistoryViewRead, lambda store, scope: store.history_view_read(scope.filter_key)),
    "history/view/write": Action(HistoryViewWrite, lambda store, state: store.history_view_write(
        state.filter_key, state.filters.model_dump(mode="json"), state.view.model_dump(mode="json"))),
    "activity/read": Action(ActivityScope, lambda store, scope: _activity_call(store, "activity", scope.timezone,
        **({"year": scope.year} if scope.year is not None else {}))),
    "activity/events": Action(ActivityEvents, lambda store, batch: _activity_call(store, "activity_events", batch.model_dump(mode="json"))),
    "speech/play": Action(PointReference, lambda store, point: speech.play(store, point.record_id)),
    "speech/status": Action(StrictModel, lambda store, _: speech.status()),
    "changes/read": Action(StrictModel, lambda store, _: store.versions()),
    "settings/read": Action(StrictModel, lambda store, _: store.settings()),
    "settings/update": Action(SettingsPatch, lambda store, patch: store.settings(patch)),
    "languages/list": Action(StrictModel, lambda store, _: store.languages()),
    "scenes/list": Action(SceneScope, lambda store, scope: store.scenes(**scope.model_dump())),
    "exports/preview": Action(ExportSelection, preview_export),
    "exports/history": Action(ExportSelection, export_history),
    "points/query": Action(Query, lambda store, query: store.query(**query.model_dump())),
    "points/save-counts": Action(SaveCountScope, lambda store, scope: store.save_counts(**scope.model_dump())),
    "points/read": Action(PointReference, lambda store, point: store.get_point(point.record_id)),
    "points/image": Action(PointReference, _point_image),
    "points/view": Action(PointReference, lambda store, point: store.record_view(point.record_id)),
    "points/update": Action(PointUpdate, lambda store, update: store.update(
        update.record_id, update.patch, update.expected_revision)),
    "points/delete": Action(PointReference, lambda store, point: store.delete(point.record_id)),
}


def dispatch(store: Store, request):
    if (not isinstance(request, dict) or not {"action", "arguments"}.issubset(request)
            or not set(request).issubset({"action", "arguments", "expected_epoch"})):
        raise ValueError("Invalid envelope")
    name = request["action"]
    if isinstance(name, str) and name in ACCOUNT_ACTIONS:
        return account_action(store, name, request["arguments"])
    if not isinstance(name, str) or name not in ACTIONS:
        raise ValueError("Unknown action")
    expected = request.get("expected_epoch")
    if expected is not None and (type(expected) is not int or expected < 0):
        raise ValueError("Invalid account epoch")
    binder = getattr(store, "expect_epoch", None)
    if binder is not None:
        with binder(expected, require_cloud=name in {"feedback/contact", "settings/update", "points/update", "points/delete", "points/view", "points/image", "activity/read", "activity/events", "exports/preview", "exports/history", "history/view/read", "history/view/write", "quiz/preview", "quiz/start", "quiz/read", "quiz/image", "quiz/answer", "quiz/next", "quiz/abandon"}):
            return ACTIONS[name].call(store, request["arguments"])
    return ACTIONS[name].call(store, request["arguments"])
