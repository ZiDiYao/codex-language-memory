"""Strict page-only audio proxy. It never invokes platform speech or accepts text."""
from typing import Annotated

from pydantic import Field

from desktop_store import CloudFeatureUnavailable
from quiz_models import QuizAudioContext
from store import RecordId


class AudioRequest(QuizAudioContext):
    record_id: RecordId
    expected_epoch: Annotated[int, Field(strict=True, ge=0)] | None = None


def audio_response(store, payload):
    request = AudioRequest.model_validate(payload)
    binder = getattr(store, "expect_epoch", None)
    if binder is None or not hasattr(store, "audio"):
        raise CloudFeatureUnavailable("cloud_speech")
    with binder(request.expected_epoch, require_cloud=True):
        context = request.model_dump(include={"quiz_session_id", "quiz_question_id"}, exclude_none=True)
        result = store.audio(request.record_id, **context)
    if result.get("status") == "not_found":
        return 404, {"error": "not_found"}, "application/json"
    if result.get("status") != "ok":
        code = result.get("error")
        if code not in ("speech_busy", "speech_language_unavailable", "speech_unavailable",
                        "speech_sandbox_limited", "speech_not_found", "speech_pronunciation_ambiguous"):
            code = "speech_unavailable"
        return {"speech_busy": 429, "speech_language_unavailable": 422, "speech_sandbox_limited": 422,
                "speech_not_found": 422, "speech_pronunciation_ambiguous": 422}.get(code, 503), {"error": code}, "application/json"
    body, mime = result.get("audio"), result.get("mime_type")
    if not isinstance(body, bytes) or not 0 < len(body) <= 2 * 1024 * 1024 or mime not in ("audio/wav", "audio/mpeg"):
        raise ValueError("Invalid audio response")
    return 200, body, mime
