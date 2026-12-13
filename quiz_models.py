"""Strict page-only Quiz requests shared by the native action and REST boundaries."""

import re
from typing import Annotated, Literal

from pydantic import Field, StringConstraints, field_validator, model_validator

from store import Language, QueryDatetime, RequestId, SceneName, StrictModel


QUIZ_UUID_PATTERN = (r"(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}"
                    r"|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)")
QuizId = Annotated[str, StringConstraints(to_lower=True, pattern=r"^" + QUIZ_UUID_PATTERN + r"$")]
QuizMode = Literal["random", "image", "audio", "meaning", "combined"]
QuizModality = Literal["image", "audio", "meaning"]


class QuizScope(StrictModel):
    language: Language | None = None
    scene: SceneName | None = None
    favorite: bool | None = None
    review: Literal["missed"] | None = None
    kinds: Annotated[list[Literal["word", "expression"]], Field(min_length=1, max_length=2)] | None = None
    date_field: Literal["created_at"] = "created_at"
    start_at: QueryDatetime | None = None
    end_at: QueryDatetime | None = None

    @field_validator("review", "kinds", mode="before")
    @classmethod
    def explicit_scope_values_cannot_be_null(cls, value):
        if value is None:
            raise ValueError("Quiz review and kinds must be omitted or explicitly selected")
        return value

    @field_validator("kinds")
    @classmethod
    def unique_kinds(cls, value):
        if value is not None and len(set(value)) != len(value):
            raise ValueError("Quiz kinds must be unique")
        return value

    @model_validator(mode="after")
    def ordered_range(self):
        if self.start_at is not None and self.end_at is not None and self.start_at >= self.end_at:
            raise ValueError("start_at must precede exclusive end_at")
        return self


class QuizSetup(StrictModel):
    scope: QuizScope = Field(default_factory=QuizScope)
    mode: QuizMode = "random"
    modes: Annotated[list[QuizModality], Field(min_length=1, max_length=3)] | None = None
    count: Annotated[int, Field(ge=1, le=50)] = 10
    difficulty: Annotated[int, Field(ge=1, le=4)] | None = None

    @field_validator("difficulty", mode="before")
    @classmethod
    def explicit_difficulty_cannot_be_null(cls, value):
        if value is None:
            raise ValueError("Quiz difficulty must be omitted or selected")
        return value

    @model_validator(mode="after")
    def unique_modes(self):
        if self.modes is not None and len(set(self.modes)) != len(self.modes):
            raise ValueError("Quiz modes must be unique")
        if self.mode == "combined" and self.modes is not None and len(self.modes) < 2:
            raise ValueError("Combined Quiz requires at least two modes")
        return self


class QuizPreview(QuizSetup):
    request_id: RequestId | None = None


class QuizStart(QuizSetup):
    request_id: RequestId


class QuizRead(StrictModel):
    session_id: QuizId


class QuizImage(QuizRead):
    question_id: QuizId


class QuizAnswerBody(StrictModel):
    question_id: QuizId
    answer: Annotated[str, StringConstraints(min_length=1, max_length=500)] | None = None
    answer_kind: Literal["typed", "unknown"] | None = None
    request_id: RequestId

    @field_validator("answer")
    @classmethod
    def valid_answer_text(cls, value):
        if value is None:
            return value
        if any(char == "\x00" or 0xD800 <= ord(char) <= 0xDFFF for char in value):
            raise ValueError("Invalid answer text")
        return value

    @model_validator(mode="after")
    def explicit_unknown_or_typed_answer(self):
        if "answer_kind" in self.model_fields_set and self.answer_kind is None:
            raise ValueError("Invalid answer kind")
        if self.answer_kind == "unknown":
            if "answer" in self.model_fields_set:
                raise ValueError("Unknown responses must not contain an answer")
        elif self.answer is None:
            raise ValueError("Typed responses require an answer")
        return self


class QuizAnswer(QuizAnswerBody):
    session_id: QuizId


class QuizNextBody(StrictModel):
    question_id: QuizId
    request_id: RequestId


class QuizNext(QuizNextBody):
    session_id: QuizId


class QuizAbandonBody(StrictModel):
    pass


class QuizAbandon(QuizAbandonBody):
    session_id: QuizId


class QuizAudioContext(StrictModel):
    quiz_session_id: QuizId | None = None
    quiz_question_id: QuizId | None = None

    @model_validator(mode="after")
    def paired_question_binding(self):
        if (self.quiz_session_id is None) != (self.quiz_question_id is None):
            raise ValueError("Quiz audio requires both session and question identifiers")
        return self


QUIZ_MODELS = {"preview": QuizPreview, "start": QuizStart, "read": QuizRead,
               "answer": QuizAnswer, "next": QuizNext, "abandon": QuizAbandon}


def quiz_route(method, path):
    """Recognize exact Quiz REST routes; no URLs, query strings or arbitrary paths."""
    if not isinstance(method, str) or not isinstance(path, str):
        return None
    if method == "POST" and path == "/v1/quiz/preview":
        return "preview"
    if method == "POST" and path == "/v1/quiz/sessions":
        return "start"
    match = re.fullmatch(r"/v1/quiz/sessions/(" + QUIZ_UUID_PATTERN + r")(?:/(answers|next|abandon))?", path)
    if match is None:
        return None
    if method == "GET" and match[2] is None:
        return "read"
    if method == "POST" and match[2] in ("answers", "next", "abandon"):
        return "answer" if match[2] == "answers" else match[2]
    return None
