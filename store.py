import base64
import hashlib
import json
import re
import sqlite3
import unicodedata
from contextlib import contextmanager, nullcontext
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Annotated, Literal

from pydantic import BaseModel, BeforeValidator, ConfigDict, Field, StringConstraints, ValidationError, field_validator, model_validator

from learning import ALGORITHM, advance, memory_snapshot, recall_rating
from scenes import infer_scenes, unique_scenes
from study import STUDY_SCHEMA
from word_records import generated_note, merge_sense, migrate_words, resolve_id
from point_deletion import deleted_capture_results, deleted_review_result, scoped_receipt

Kind = Literal["word", "expression", "grammar", "correction"]
Status = Literal["new", "mastered"]
ReviewResult = Literal["correct", "partial", "incorrect", "skipped"]
Title = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=350)]
SenseKey = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=150)]
Text = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=2000)]
Note = Annotated[str, StringConstraints(max_length=30000)]
Language = Annotated[str, StringConstraints(
    strip_whitespace=True, to_lower=True, pattern=r"^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$",
    max_length=35,
)]
RequestId = Annotated[str, StringConstraints(pattern=r"^[a-zA-Z0-9_-]{8,100}$")]
Limit = Annotated[int, Field(ge=1, le=50)]
RecordId = Annotated[int, Field(gt=0)]
RecordIds = Annotated[list[RecordId], Field(min_length=1, max_length=500)]
Revision = Annotated[str, StringConstraints(pattern=r"^[a-f0-9]{64}$")]
def clean_scene_name(value):
    return " ".join(unicodedata.normalize("NFKC", value).split()) if isinstance(value, str) else value


SceneName = Annotated[str, StringConstraints(
    strip_whitespace=True, min_length=1, max_length=80, pattern=r"^[^,;]+$",
), BeforeValidator(clean_scene_name)]
Scenes = Annotated[list[SceneName], Field(max_length=12)]


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


QueryDateField = Literal["created_at", "last_seen_at"]
EncounterBound = Annotated[int, Field(strict=True, gt=0, le=9007199254740991)]


def query_utc_datetime(value):
    if isinstance(value, str):
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)", value):
            raise ValueError("Expected an ISO UTC timestamp")
        value = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if not isinstance(value, datetime) or value.utcoffset() != timedelta(0):
        raise ValueError("Expected an ISO UTC timestamp")
    return value.astimezone(timezone.utc)


QueryDatetime = Annotated[datetime, BeforeValidator(query_utc_datetime)]


class AdvancedFilters(StrictModel):
    date_field: QueryDateField = "last_seen_at"
    start_at: QueryDatetime | None = None
    end_at: QueryDatetime | None = None
    min_encounters: EncounterBound | None = None
    max_encounters: EncounterBound | None = None
    viewed: bool | None = None

    @model_validator(mode="after")
    def ordered_ranges(self):
        if self.start_at is not None and self.end_at is not None and self.start_at >= self.end_at:
            raise ValueError("start_at must precede exclusive end_at")
        if self.min_encounters is not None and self.max_encounters is not None and self.min_encounters > self.max_encounters:
            raise ValueError("min_encounters must not exceed max_encounters")
        return self

    def cursor_scope(self):
        return [self.date_field, self.start_at.isoformat(timespec="microseconds") if self.start_at else None,
                self.end_at.isoformat(timespec="microseconds") if self.end_at else None,
                self.min_encounters, self.max_encounters, self.viewed]


class SaveCountScope(StrictModel):
    keyword: Title | None = None
    kind: Kind | None = None
    scene: SceneName | None = None
    language: Language | None = None
    status: Status | None = None
    favorite: bool | None = None
    include_variants: bool = False
    needs_enrichment: bool = False
    date_field: QueryDateField = "last_seen_at"
    start_at: QueryDatetime | None = None
    end_at: QueryDatetime | None = None
    viewed: bool | None = None

    @model_validator(mode="after")
    def ordered_dates(self):
        AdvancedFilters(date_field=self.date_field, start_at=self.start_at, end_at=self.end_at, viewed=self.viewed)
        return self


class Example(StrictModel):
    text: Text
    translation: Text | None = None


class Content(StrictModel):
    meaning: Text | None = None
    context: Text | None = None
    corrected_sentence: Text | None = None
    explanation: Text | None = None
    examples: Annotated[list[Example], Field(max_length=5)] | None = None
    scenes: Scenes | None = None

    @field_validator("scenes")
    @classmethod
    def normalize_scenes(cls, values):
        return unique_scenes(values) if values is not None else None


class KnowledgePoint(Content):
    kind: Kind
    language: Language
    title: Title
    sense_key: SenseKey
    meaning: Text
    explanation: Text
    examples: Annotated[list[Example], Field(min_length=2, max_length=5)]

    @field_validator("examples")
    @classmethod
    def distinct_examples(cls, examples):
        if len({normalized(example.text) for example in examples}) != len(examples):
            raise ValueError("Provide distinct example sentences, not repeated originals")
        return examples


class Patch(Content):
    note: Note | None = None
    title: Title | None = None
    sense_key: SenseKey | None = None
    meaning: Text | None = None
    status: Status | None = None
    review_result: ReviewResult | None = None
    favorite: bool = False


class Review(StrictModel):
    result: ReviewResult
    assisted: bool = False
    effort: Literal["standard", "hard", "easy"] = "standard"
    prompt: Text | None = None
    answer: Text | None = None

    @model_validator(mode="after")
    def effort_requires_success(self):
        if self.effort != "standard" and (self.result != "correct" or self.assisted):
            raise ValueError("Recall effort applies only to an unassisted correct answer")
        return self


class LearnerPreferences(StrictModel):
    explanation_language: Language | None = None
    explanation_style: Literal["concise", "detailed"] | None = None
    learning_goal: Text | None = None
    interests: Annotated[list[Title], Field(max_length=8)] | None = None


CaptureMode = Literal["automatic", "explicit"]
CaptureTypes = Annotated[list[Kind], Field(max_length=4)]
UILanguage = Literal["en", "zh", "ja", "ko", "fr", "es"]


def valid_learning_instructions(value):
    if isinstance(value, str):
        if "\x00" in value:
            raise ValueError("Learning instructions cannot contain a NUL character")
        try:
            value.encode("utf-8")
        except UnicodeEncodeError:
            raise ValueError("Learning instructions must contain valid Unicode characters") from None
    return value


EnglishLearningInstructions = Annotated[str, StringConstraints(
    strip_whitespace=True, max_length=1500,
), BeforeValidator(valid_learning_instructions)]


class LearningSettings(StrictModel):
    enabled: bool = True
    word_images_enabled: bool = True
    ui_language: UILanguage = "en"
    first_language: Language | None = None
    explanation_language: Language | None = None
    english_learning_instructions: EnglishLearningInstructions = ""
    enabled_types: CaptureTypes = ["word", "expression", "grammar", "correction"]

    @model_validator(mode="before")
    @classmethod
    def discard_retired_preferences(cls, values):
        values = dict(values)
        for key in ("capture_mode", "target_language", "target_languages"):
            values.pop(key, None)
        return values


class SettingsPatch(StrictModel):
    enabled: bool | None = None
    word_images_enabled: bool | None = None
    ui_language: UILanguage | None = None
    first_language: Language | None = None
    explanation_language: Language | None = None
    english_learning_instructions: EnglishLearningInstructions | None = None
    enabled_types: CaptureTypes | None = None


SCHEMA = """
CREATE TABLE IF NOT EXISTS settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    recording INTEGER NOT NULL CHECK (recording IN (0, 1))
);
INSERT OR IGNORE INTO settings VALUES (1, 1);

CREATE TABLE IF NOT EXISTS capture_preferences (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    data TEXT NOT NULL
);
INSERT OR IGNORE INTO capture_preferences VALUES (1, '{}');

CREATE TABLE IF NOT EXISTS knowledge (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    language TEXT NOT NULL,
    title TEXT NOT NULL,
    title_key TEXT NOT NULL,
    sense_key TEXT NOT NULL,
    meaning TEXT NOT NULL,
    context TEXT,
    corrected_sentence TEXT,
    explanation TEXT,
    examples TEXT,
    created_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    encounter_count INTEGER NOT NULL DEFAULT 1,
    favorite INTEGER NOT NULL DEFAULT 0 CHECK (favorite IN (0, 1)),
    status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'mastered')),
    last_reviewed_at TEXT,
    last_review_result TEXT,
    note TEXT,
    scenes TEXT,
    scenes_custom INTEGER NOT NULL DEFAULT 0,
    UNIQUE (kind, language, title_key, sense_key)
);

CREATE TABLE IF NOT EXISTS save_requests (
    request_id TEXT PRIMARY KEY,
    fingerprint TEXT NOT NULL,
    results TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS knowledge_views (
    point_id INTEGER PRIMARY KEY REFERENCES knowledge(id) ON DELETE CASCADE,
    viewed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS encounters (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    record_id INTEGER NOT NULL REFERENCES knowledge(id) ON DELETE CASCADE,
    request_id TEXT NOT NULL,
    occurred_at TEXT NOT NULL,
    context TEXT,
    source TEXT NOT NULL,
    UNIQUE (request_id, record_id)
);
CREATE INDEX IF NOT EXISTS encounters_by_point ON encounters(record_id, id DESC);

CREATE TABLE IF NOT EXISTS memory_states (
    record_id INTEGER PRIMARY KEY REFERENCES knowledge(id) ON DELETE CASCADE,
    card TEXT NOT NULL,
    due_at TEXT NOT NULL,
    rated_reviews INTEGER NOT NULL,
    algorithm TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS memory_due ON memory_states(due_at);

CREATE TABLE IF NOT EXISTS review_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    record_id INTEGER NOT NULL REFERENCES knowledge(id) ON DELETE CASCADE,
    occurred_at TEXT NOT NULL,
    result TEXT NOT NULL,
    assisted INTEGER NOT NULL,
    effort TEXT NOT NULL,
    prompt TEXT,
    answer TEXT,
    rating INTEGER,
    predicted_recall REAL,
    fsrs_log TEXT,
    algorithm TEXT
);
CREATE INDEX IF NOT EXISTS reviews_by_point ON review_events(record_id, id DESC);

CREATE TABLE IF NOT EXISTS review_requests (
    request_id TEXT PRIMARY KEY,
    fingerprint TEXT NOT NULL,
    result TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS learner_preferences (
    language TEXT PRIMARY KEY,
    data TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS export_receipts (
    scope TEXT PRIMARY KEY,
    data TEXT NOT NULL
);

-- A pre-upgrade page may still hold a connection with foreign keys disabled.
CREATE TRIGGER IF NOT EXISTS learning_evidence_deleted AFTER DELETE ON knowledge
BEGIN
    DELETE FROM encounters WHERE record_id = OLD.id;
    DELETE FROM review_events WHERE record_id = OLD.id;
    DELETE FROM memory_states WHERE record_id = OLD.id;
END;

CREATE TABLE IF NOT EXISTS change_versions (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    content INTEGER NOT NULL DEFAULT 0,
    preferences INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO change_versions (id) VALUES (1);
CREATE TRIGGER IF NOT EXISTS knowledge_added AFTER INSERT ON knowledge
BEGIN UPDATE change_versions SET content = content + 1 WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS knowledge_updated AFTER UPDATE ON knowledge
BEGIN UPDATE change_versions SET content = content + 1 WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS knowledge_deleted AFTER DELETE ON knowledge
BEGIN UPDATE change_versions SET content = content + 1 WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS preferences_updated AFTER UPDATE ON capture_preferences
BEGIN UPDATE change_versions SET preferences = preferences + 1 WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS recording_updated AFTER UPDATE ON settings
BEGIN UPDATE change_versions SET preferences = preferences + 1 WHERE id = 1; END;

"""


def normalized(value: str) -> str:
    return " ".join(unicodedata.normalize("NFKC", value).casefold().split())


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="microseconds")


def utc_timestamp_key(value):
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc).isoformat(timespec="microseconds")


def encode(value) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def example_count(value: str | None) -> int:
    return len({normalized(item["text"]) for item in json.loads(value or "[]")})


def record(row: sqlite3.Row) -> dict:
    result = dict(row)
    result.pop("title_key")
    result.pop("scenes_custom", None)
    result["favorite"] = bool(result.get("favorite", False))
    result["scenes"] = json.loads(result.get("scenes") or "[]")
    result["examples"] = json.loads(result["examples"]) if result["examples"] else []
    result["additional_senses"] = json.loads(result.get("additional_senses") or "[]")
    result["content_ready"] = result["note"] is not None or bool(
        result["explanation"] and result["explanation"].strip() and example_count(row["examples"]) >= 2
    )
    result["revision"] = hashlib.sha256(encode({key: result.get(key) for key in (
        "title", "sense_key", "meaning", "context", "corrected_sentence", "explanation", "examples", "status", "note", "additional_senses", "scenes", "favorite",
    )}).encode()).hexdigest()
    result["note_is_custom"] = result["note"] is not None
    if result["note"] is None:
        result["note"] = generated_note(result)
    lines = [line.strip() for line in result["note"].splitlines() if line.strip()]
    result["note_title"] = lines[0][:350] if lines else ""
    result["note_preview"] = lines[1][:500] if len(lines) > 1 else ""
    return result


def content_fields(value: dict) -> dict:
    if "title" in value:
        value["title_key"] = normalized(value["title"])
    if "sense_key" in value:
        value["sense_key"] = normalized(value["sense_key"])
    if value.get("examples") is not None:
        value["examples"] = encode(value["examples"])
    if value.get("scenes") is not None:
        value["scenes"] = encode(value["scenes"])
    return value


class Store:
    def __init__(self, path: Path):
        self.path = path
        self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.path.touch(mode=0o600, exist_ok=True)
        with self.connection() as db:
            db.executescript("BEGIN IMMEDIATE;\n" + SCHEMA + STUDY_SCHEMA)
            # Additive migration preserves source fields for deduplication and rollback.
            columns = {row["name"] for row in db.execute("PRAGMA table_info(knowledge)")}
            if "note" not in columns:
                db.execute("ALTER TABLE knowledge ADD COLUMN note TEXT")
            if "scenes" not in columns:
                db.execute("ALTER TABLE knowledge ADD COLUMN scenes TEXT")
            if "scenes_custom" not in columns:
                db.execute("ALTER TABLE knowledge ADD COLUMN scenes_custom INTEGER NOT NULL DEFAULT 0")
            if "favorite" not in columns:
                db.execute("ALTER TABLE knowledge ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0 CHECK (favorite IN (0, 1))")
            db.execute("UPDATE knowledge SET status = 'new' WHERE status = 'learning'")
            migrate_words(db)
            for row in db.execute("SELECT * FROM knowledge WHERE scenes IS NULL").fetchall():
                labels = self._canonical_scenes(db, infer_scenes(dict(row)))
                db.execute("UPDATE knowledge SET scenes = ? WHERE id = ?", (encode(labels), row["id"]))

    @contextmanager
    def connection(self, *, write=False):
        db = sqlite3.connect(self.path, timeout=10)
        db.execute("PRAGMA foreign_keys = ON")
        db.row_factory = sqlite3.Row
        db.create_function("normalize", 1, normalized, deterministic=True)
        db.create_function("example_count", 1, example_count, deterministic=True)
        db.create_function("utc_timestamp_key", 1, utc_timestamp_key, deterministic=True)
        try:
            with db:
                if write:
                    db.execute("BEGIN IMMEDIATE")
                yield db
        finally:
            db.close()

    def versions(self):
        with self.connection() as db:
            row = db.execute("SELECT content, preferences, COALESCE((SELECT MAX(id) FROM knowledge), 0) AS latest_point_id "
                             "FROM change_versions WHERE id = 1").fetchone()
            return dict(row)

    def history_view_read(self, filter_key=None):
        from ui_state import HistoryViewState
        return HistoryViewState(self.path.with_suffix(self.path.suffix + ".ui-state.json")).read("local", filter_key)

    def history_view_write(self, filter_key, filters, view):
        from ui_state import HistoryViewState
        return HistoryViewState(self.path.with_suffix(self.path.suffix + ".ui-state.json")).write(
            "local", {"filter_key": filter_key, "filters": filters, "view": view})

    def export_receipt(self, scope, receipt=None):
        with self.connection(write=receipt is not None) as db:
            if receipt is not None:
                db.execute("INSERT INTO export_receipts (scope, data) VALUES (?, ?) "
                           "ON CONFLICT(scope) DO UPDATE SET data = excluded.data", (scope, encode(receipt)))
            row = db.execute("SELECT data FROM export_receipts WHERE scope = ?", (scope,)).fetchone()
            return json.loads(row[0]) if row else None

    def recording(self, enabled: bool | None = None) -> dict:
        with self.connection(write=enabled is not None) as db:
            if enabled is not None:
                db.execute("UPDATE settings SET recording = ? WHERE id = 1", (enabled,))
            return {"enabled": bool(db.execute("SELECT recording FROM settings").fetchone()[0])}

    def _settings(self, db) -> dict:
        preferences = json.loads(db.execute("SELECT data FROM capture_preferences").fetchone()[0])
        preferences["enabled"] = bool(db.execute("SELECT recording FROM settings").fetchone()[0])
        row = db.execute("SELECT data FROM learner_preferences WHERE language = '*' ").fetchone()
        learner = json.loads(row[0]) if row else {}
        preferences["first_language"] = learner.get("first_language")
        preferences["explanation_language"] = learner.get("explanation_language")
        preferences["english_learning_instructions"] = learner.get("english_learning_instructions", "")
        return LearningSettings.model_validate(preferences).model_dump()

    def settings(self, patch: SettingsPatch | None = None) -> dict:
        with self.connection(write=patch is not None) as db:
            current = self._settings(db)
            if patch is not None:
                changes = patch.model_dump(exclude_unset=True)
                current.update(changes)
                current = LearningSettings.model_validate(current).model_dump()
                db.execute("UPDATE settings SET recording = ? WHERE id = 1", (current["enabled"],))
                shared_preferences = ("first_language", "explanation_language", "english_learning_instructions")
                preferences = {key: value for key, value in current.items() if key not in ("enabled", *shared_preferences)}
                db.execute("UPDATE capture_preferences SET data = ? WHERE id = 1", (encode(preferences),))
                if set(shared_preferences) & changes.keys():
                    row = db.execute("SELECT data FROM learner_preferences WHERE language = '*' ").fetchone()
                    learner = json.loads(row[0]) if row else {}
                    for key in shared_preferences:
                        if key in changes:
                            if current[key] is None or current[key] == "":
                                learner.pop(key, None)
                            else:
                                learner[key] = current[key]
                    db.execute("INSERT INTO learner_preferences VALUES ('*', ?, ?) ON CONFLICT(language) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at",
                               (encode(learner), now()))
            return current

    def save(self, request_id: str, items: list, source: CaptureMode = "automatic") -> dict:
        # Preserve fingerprints for automatic requests made by the original version.
        payload = items if source == "automatic" else {"source": source, "items": items}
        fingerprint = hashlib.sha256(encode(payload).encode("utf-8")).hexdigest()
        # Validation results, encounters and the receipt commit together. Helpers
        # must use this connection rather than opening their own transactions.
        with self.connection(write=True) as db:
            replay = self._replay_save(db, request_id, fingerprint)
            if replay is not None:
                return replay
            settings = self._settings(db)
            if not settings["enabled"]:
                return {"status": "paused", "results": []}
            timestamp, seen = now(), set()
            results = []
            for index, item in enumerate(items):
                result = self._save_point(db, item, request_id, source, timestamp,
                                          seen, settings["enabled_types"])
                results.append({"index": index, **result})
            db.execute("INSERT INTO save_requests VALUES (?, ?, ?)",
                       (request_id, fingerprint, encode(results)))
            return {"status": "processed", "replayed": False, "results": results}

    def _replay_save(self, db, request_id, fingerprint):
        receipt = db.execute(
            "SELECT fingerprint, results FROM save_requests WHERE request_id = ?", (request_id,)
        ).fetchone()
        if receipt is None:
            return None
        if receipt["fingerprint"] != fingerprint:
            return {"status": "failed", "error": "request_id_conflict"}
        results = json.loads(receipt["results"])
        for result in results:
            if "id" in result:
                result["id"] = resolve_id(db, result["id"])
                if not db.execute("SELECT 1 FROM knowledge WHERE id = ?", (result["id"],)).fetchone():
                    result["deleted"] = True
        return {"status": "processed", "replayed": True, "results": results}

    def _save_point(self, db, item, request_id, source, timestamp, seen, enabled_types):
        try:
            point = KnowledgePoint.model_validate(item)
        except ValidationError as error:
            return {"status": "failed", "errors": [
                {"field": ".".join(map(str, detail["loc"])), "message": detail["msg"]}
                for detail in error.errors()
            ]}
        if point.kind not in enabled_types:
            return {"status": "skipped", "reason": "type_disabled"}
        data = content_fields(point.model_dump(exclude_none=True))
        key = tuple(data[field] for field in ("kind", "language", "title_key", "sense_key"))
        if key in seen:
            return {"status": "failed", "error": "duplicate_in_batch"}
        seen.add(key)
        identity = "kind = ? AND language = ? AND title_key = ?"
        identity_args = key[:3]
        if point.kind != "word":
            identity += " AND sense_key = ?"
            identity_args = key
        existing = db.execute(f"SELECT * FROM knowledge WHERE {identity}", identity_args).fetchone()
        if existing is None:
            labels = point.scenes if point.scenes is not None else infer_scenes(point.model_dump())
            data["scenes"] = encode(self._canonical_scenes(db, labels))
        elif point.scenes is not None and not existing["scenes_custom"]:
            combined = unique_scenes([*json.loads(existing["scenes"] or "[]"), *point.scenes])
            if len(combined) > 12:
                return {"status": "failed", "error": "scene_limit_exceeded"}
        already_encountered = existing is not None and db.execute(
            "SELECT 1 FROM encounters WHERE record_id = ? AND request_id = ?",
            (existing["id"], request_id),
        ).fetchone() is not None
        result = (self._merge_point(db, existing, point, timestamp, not already_encountered) if existing
                  else self._insert_point(db, data, timestamp))
        self._save_encounter(db, result["id"], request_id, timestamp, point.context, source)
        return result

    @staticmethod
    def _save_encounter(db, identifier, request_id, timestamp, context, source):
        previous = db.execute("SELECT context FROM encounters WHERE record_id = ? AND request_id = ?",
                              (identifier, request_id)).fetchone()
        if previous:
            contexts = list(dict.fromkeys(filter(None, (previous["context"], context))))
            db.execute("UPDATE encounters SET context = ? WHERE record_id = ? AND request_id = ?",
                       ("\n\n".join(contexts) or None, identifier, request_id))
            return
        db.execute("INSERT INTO encounters (record_id, request_id, occurred_at, context, source) VALUES (?, ?, ?, ?, ?)",
                   (identifier, request_id, timestamp, context, source))

    def _merge_point(self, db, existing, point, timestamp, new_encounter=True):
        # Keep curated content. Refresh the latest supplied learning context.
        extras = existing["additional_senses"]
        same_sense = normalized(point.sense_key) == existing["sense_key"]
        if point.kind == "word":
            extras = encode(merge_sense(dict(existing), point.model_dump()))
        scenes = json.loads(existing["scenes"] or "[]")
        if point.scenes is not None and not existing["scenes_custom"]:
            scenes = self._canonical_scenes(db, [*scenes, *point.scenes])
        db.execute(
            """UPDATE knowledge SET encounter_count = encounter_count + ?,
               repeat_priority = repeat_priority + ?, additional_senses = ?,
               last_seen_at = ?, context = COALESCE(?, context),
               explanation = COALESCE(NULLIF(explanation, ''), ?), examples = ?,
               corrected_sentence = COALESCE(corrected_sentence, ?), scenes = ? WHERE id = ?""",
            (int(new_encounter), int(new_encounter), extras, timestamp,
             point.context if same_sense else None, point.explanation if same_sense else None,
             self._merge_examples(existing, point.examples) if same_sense else existing["examples"],
             point.corrected_sentence if same_sense else None, encode(scenes), existing["id"]),
        )
        return {"status": "merged", "id": existing["id"],
                "encounter_count": existing["encounter_count"] + int(new_encounter)}

    @staticmethod
    def _merge_examples(existing, examples):
        if existing["note"] is not None or example_count(existing["examples"]) >= 2:
            return existing["examples"]
        combined = json.loads(existing["examples"] or "[]")
        originals = {normalized(item["text"]) for item in combined}
        for example in examples:
            if normalized(example.text) not in originals and len(combined) < 5:
                combined.append(example.model_dump(exclude_none=True))
                originals.add(normalized(example.text))
        return encode(combined)

    @staticmethod
    def _insert_point(db, data, timestamp):
        data.update(created_at=timestamp, last_seen_at=timestamp)
        columns = ", ".join(data)
        placeholders = ", ".join("?" for _ in data)
        cursor = db.execute(f"INSERT INTO knowledge ({columns}) VALUES ({placeholders})", tuple(data.values()))
        return {"status": "added", "id": cursor.lastrowid, "encounter_count": 1}

    @staticmethod
    def _canonical_scenes(db, labels):
        names = {normalized(row[0]): row[0] for row in db.execute(
            "SELECT DISTINCT value FROM knowledge, json_each(COALESCE(knowledge.scenes, '[]')) ORDER BY knowledge.id"
        )}
        return unique_scenes(names.get(normalized(label), label) for label in labels)

    def _filters(self, *, keyword=None, kind=None, language=None, status=None, scene=None, favorite=None,
                 date_field="last_seen_at", start_at=None, end_at=None, min_encounters=None, max_encounters=None, viewed=None,
                 include_variants=False, needs_enrichment=False, record_ids=None):
        advanced = AdvancedFilters(date_field=date_field, start_at=start_at, end_at=end_at,
                                   min_encounters=min_encounters, max_encounters=max_encounters, viewed=viewed)
        if favorite is not None and type(favorite) is not bool:
            raise ValueError("Invalid favorite filter")
        filters = []
        params = []
        if record_ids is not None:
            placeholders = ",".join("?" for _ in record_ids)
            filters.append(f"(knowledge.id IN ({placeholders}) OR knowledge.id IN "
                           f"(SELECT record_id FROM merged_words WHERE old_id IN ({placeholders})))")
            params.extend(record_ids * 2)
        for column, value in (("kind", kind), ("status", status)):
            if value is not None:
                filters.append(f"{column} = ?")
                params.append(value)
        if favorite is not None:
            filters.append("favorite = ?")
            params.append(favorite)
        for value, operator in ((advanced.start_at, ">="), (advanced.end_at, "<")):
            if value is not None:
                filters.append(f"utc_timestamp_key({advanced.date_field}) {operator} ?")
                params.append(value.isoformat(timespec="microseconds"))
        for value, operator in ((advanced.min_encounters, ">="), (advanced.max_encounters, "<=")):
            if value is not None:
                filters.append(f"encounter_count {operator} ?")
                params.append(value)
        if advanced.viewed is not None:
            filters.append(("" if advanced.viewed else "NOT ") +
                           "EXISTS (SELECT 1 FROM knowledge_views WHERE point_id = knowledge.id)")
        if language is not None:
            filters.append("(language = ? OR (? AND language LIKE ?))")
            params.extend((language, include_variants, language + "-%"))
        if scene is not None:
            filters.append("EXISTS (SELECT 1 FROM json_each(COALESCE(knowledge.scenes, '[]')) WHERE normalize(value) = ?)")
            params.append(normalized(scene))
        if keyword is not None:
            columns = ("title", "sense_key", "meaning", "context", "corrected_sentence", "explanation", "examples", "note", "additional_senses")
            clauses = [f"instr(normalize(coalesce({column}, '')), ?) > 0" for column in columns]
            filters.append("(" + " OR ".join(clauses) + ")")
            params.extend([normalized(keyword)] * len(columns))
        if needs_enrichment:
            filters.append("(note IS NULL AND (explanation IS NULL OR trim(explanation) = '' OR example_count(examples) < 2))")
        return filters, params

    def query(self, *, keyword=None, kind=None, language=None, status=None, scene=None, favorite=None, limit=10, offset=0,
              include_variants=False, cursor=None, needs_enrichment=False,
              date_field="last_seen_at", start_at=None, end_at=None, min_encounters=None, max_encounters=None, viewed=None):
        advanced = AdvancedFilters(date_field=date_field, start_at=start_at, end_at=end_at,
                                   min_encounters=min_encounters, max_encounters=max_encounters, viewed=viewed)
        filters, params = self._filters(keyword=keyword, kind=kind, language=language,
                                        status=status, include_variants=include_variants,
                                        needs_enrichment=needs_enrichment, scene=scene, favorite=favorite, **advanced.model_dump())
        term = normalized(keyword or "")
        scope = hashlib.sha256(encode([term, kind, language, status, scene, include_variants, needs_enrichment,
                                      favorite, *advanced.cursor_scope()]).encode()).hexdigest()
        rank_sql = "0"
        rank_params = []
        if term:
            rank_sql = """CASE WHEN normalize(title) = ? THEN 0
                WHEN instr(normalize(title), ?) = 1 THEN 1
                WHEN instr(normalize(title), ?) > 0 THEN 2 ELSE 3 END"""
            rank_params = [term] * 3
        cursor_filter = ""
        cursor_params = []
        if cursor is not None:
            try:
                rank, stamp, identifier, cursor_scope = json.loads(base64.urlsafe_b64decode(cursor).decode())
                datetime.fromisoformat(stamp)
                if (cursor_scope != scope or type(rank) is not int or rank not in range(4)
                        or type(identifier) is not int or identifier < 1 or offset):
                    raise ValueError()
            except (ValueError, TypeError, UnicodeError):
                raise ValueError("Invalid query cursor") from None
            cursor_filter = """WHERE (search_rank > ? OR (search_rank = ? AND
                (last_seen_at < ? OR (last_seen_at = ? AND id < ?))))"""
            cursor_params = [rank, rank, stamp, stamp, identifier]
        where = " AND ".join(filters) or "1"
        with self.connection() as db:
            rows = list(db.execute(
                f"""SELECT * FROM (
                    SELECT knowledge.*, {rank_sql} AS search_rank FROM knowledge WHERE {where}
                    ) {cursor_filter}
                    ORDER BY search_rank ASC, last_seen_at DESC, id DESC LIMIT ? OFFSET ?""",
                (*rank_params, *params, *cursor_params, limit + 1, offset),
            ))
            records = [record({key: row[key] for key in row.keys() if key != "search_rank"})
                       for row in rows[:limit]]
        more = len(rows) > limit
        next_cursor = None
        if more:
            last = records[-1]
            position = [rows[limit - 1]["search_rank"], last["last_seen_at"], last["id"], scope]
            next_cursor = base64.urlsafe_b64encode(encode(position).encode()).decode()
        return {"records": records, "has_more": more, "next_cursor": next_cursor}

    def save_counts(self, **scope):
        selection = SaveCountScope.model_validate(scope)
        clauses, params = self._filters(**selection.model_dump())
        where = " AND ".join(clauses) or "1"
        with self.connection() as db:
            row = db.execute(f"""SELECT COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN encounter_count = 1 THEN 1 ELSE 0 END), 0) AS once,
                COALESCE(SUM(CASE WHEN encounter_count > 1 THEN 1 ELSE 0 END), 0) AS repeated
                FROM knowledge WHERE {where}""", params).fetchone()
            return dict(row)

    def export_records(self, *, kinds=None, date_field="created_at", start_at=None, end_at=None, **filters):
        if date_field not in {"created_at", "last_seen_at"}:
            raise ValueError("Invalid export date field")
        clauses, params = self._filters(**filters)
        if kinds is not None:
            clauses.append("kind IN (" + ",".join("?" for _ in kinds) + ")")
            params.extend(kinds)
        for value, operator in ((start_at, ">="), (end_at, "<")):
            if value is not None:
                clauses.append(f"julianday({date_field}) {operator} julianday(?)")
                params.append(value)
        where = " AND ".join(clauses) or "1"
        # Read the full filtered result from one SQLite snapshot, independent of UI pagination.
        with self.connection() as db:
            return [record(row) for row in db.execute(
                f"SELECT * FROM knowledge WHERE {where} ORDER BY last_seen_at DESC, id DESC", params,
            )]

    def review(self, *, language=None, kind=None, scene=None, limit=5, include_variants=False, include_upcoming=False,
               exclude_ids=None, _db=None):
        timestamp = now()
        clauses, params = self._filters(language=language, kind=kind, scene=scene, status="new", include_variants=include_variants)
        clauses.append("(note IS NULL OR normalize(coalesce(note, '')) <> '')")
        if exclude_ids:
            placeholders = ",".join("?" for _ in exclude_ids)
            clauses.append(f"knowledge.id NOT IN ({placeholders}) AND knowledge.id NOT IN "
                           f"(SELECT record_id FROM merged_words WHERE old_id IN ({placeholders}))")
            params.extend(exclude_ids * 2)
        where = " AND ".join(clauses)
        with (nullcontext(_db) if _db is not None else self.connection()) as db:
            if _db is None:
                db.execute("BEGIN")
            counts = dict(db.execute(
                f"""SELECT COUNT(*) AS eligible,
                    COUNT(CASE WHEN due_at <= ? THEN 1 END) AS due,
                    COUNT(CASE WHEN due_at IS NULL THEN 1 END) AS unassessed,
                    COUNT(CASE WHEN due_at > ? THEN 1 END) AS upcoming,
                    MIN(CASE WHEN due_at > ? THEN due_at END) AS next_due_at
                    FROM knowledge LEFT JOIN memory_states ON record_id = knowledge.id
                    WHERE {where}""", (timestamp, timestamp, timestamp, *params),
            ).fetchone())
            next_due = counts.pop("next_due_at")
            rows = db.execute(
                f"""SELECT knowledge.*, card, due_at, rated_reviews FROM knowledge
                    LEFT JOIN memory_states ON record_id = knowledge.id
                    WHERE {where} AND (? OR repeat_priority > 0 OR due_at IS NULL OR due_at <= ?)
                    ORDER BY CASE WHEN repeat_priority > 0 THEN 0
                                  WHEN due_at <= ? THEN 1 WHEN due_at IS NULL THEN 2 ELSE 3 END,
                             repeat_priority DESC,
                             due_at ASC, created_at ASC, id ASC LIMIT ?""",
                (*params, include_upcoming, timestamp, timestamp, limit),
            ).fetchall()
            records = []
            for row in rows:
                item = record(row)
                card = item.pop("card")
                due = item.pop("due_at")
                item["memory"] = memory_snapshot(card, timestamp, item.pop("rated_reviews") or 0)
                item["review_reason"] = ("repeated_question" if item["repeat_priority"] else
                                         "unassessed" if due is None else "due" if due <= timestamp else "upcoming")
                attempt = db.execute(
                    """SELECT occurred_at, result, assisted, prompt, answer FROM review_events
                       WHERE record_id = ? ORDER BY id DESC LIMIT 1""", (item["id"],),
                ).fetchone()
                item["last_attempt"] = dict(attempt) if attempt else None
                records.append(item)
            return {"records": records, "counts": counts, "next_due_at": next_due,
                    "as_of": timestamp, "algorithm": ALGORITHM}

    def scenes(self, *, language=None, kind=None, include_variants=False) -> dict:
        filters, params = self._filters(language=language, kind=kind, include_variants=include_variants)
        where = " AND ".join(filters) or "1"
        with self.connection() as db:
            rows = db.execute(f"SELECT knowledge.id, scenes FROM knowledge WHERE {where}", params).fetchall()
        labels, counts = {}, {}
        total = 0
        for row in rows:
            values = unique_scenes(json.loads(row["scenes"] or "[]"))
            total += bool(values)
            for name in values:
                key = normalized(name)
                labels.setdefault(key, name)
                counts[key] = counts.get(key, 0) + 1
        return {"scenes": [{"name": labels[key], "count": counts[key]} for key in sorted(labels)], "total": total}

    def languages(self) -> dict:
        with self.connection() as db:
            codes = set()
            counts = {}
            kinds = {}
            by_language = {}
            for row in db.execute("SELECT language, kind, COUNT(*) AS total FROM knowledge GROUP BY language, kind"):
                codes.add(row["language"])
                base = row["language"].split("-")[0]
                counts[base] = counts.get(base, 0) + row["total"]
                kinds[row["kind"]] = kinds.get(row["kind"], 0) + row["total"]
                group = by_language.setdefault(base, {})
                group[row["kind"]] = group.get(row["kind"], 0) + row["total"]
            codes.update(counts)
            return {"languages": sorted(codes), "counts": counts, "kinds": kinds, "by_language": by_language}

    def get_point(self, record_id: int) -> dict:
        with self.connection() as db:
            record_id = resolve_id(db, record_id)
            row = db.execute("SELECT * FROM knowledge WHERE id = ?", (record_id,)).fetchone()
            return {"status": "found", "record": record(row)} if row else {"status": "not_found"}

    def record_view(self, record_id: int) -> dict:
        if type(record_id) is not int or not 0 < record_id <= 9007199254740991:
            raise ValueError("Invalid record id")
        with self.connection(write=True) as db:
            record_id = resolve_id(db, record_id)
            if not db.execute("SELECT 1 FROM knowledge WHERE id = ?", (record_id,)).fetchone():
                return {"status": "not_found"}
            db.execute("INSERT OR IGNORE INTO knowledge_views (point_id, viewed_at) VALUES (?, ?)", (record_id, now()))
            return {"status": "recorded", "record_id": record_id, "viewed": True}

    def update(self, record_id: int, patch: Patch, expected_revision: str | None = None) -> dict:
        changes = patch.model_dump(exclude_unset=True)
        if not changes:
            return {"status": "failed", "error": "empty_patch"}
        for required in ("title", "sense_key", "meaning", "status", "review_result", "scenes"):
            if required in changes and changes[required] is None:
                return {"status": "failed", "error": f"{required}_cannot_be_null"}
        if "review_result" in changes:
            return {"status": "failed", "error": "use_record_review_with_request_id"}
        data = content_fields(dict(changes))
        with self.connection(write=True) as db:
            record_id = resolve_id(db, record_id)
            if expected_revision is not None:
                current = db.execute("SELECT * FROM knowledge WHERE id = ?", (record_id,)).fetchone()
                if current is None:
                    return {"status": "not_found"}
                if record(current)["revision"] != expected_revision:
                    return {"status": "failed", "error": "edit_conflict", "record": record(current)}
            if "scenes" in changes:
                data["scenes"] = encode(self._canonical_scenes(db, changes["scenes"]))
                data["scenes_custom"] = 1
            assignments = ", ".join(f"{column} = ?" for column in data)
            try:
                cursor = db.execute(
                    f"UPDATE knowledge SET {assignments} WHERE id = ?",
                    (*data.values(), record_id),
                )
            except sqlite3.IntegrityError:
                return {"status": "failed", "error": "identity_conflict"}
            if not cursor.rowcount:
                return {"status": "not_found"}
            row = db.execute("SELECT * FROM knowledge WHERE id = ?", (record_id,)).fetchone()
            return {"status": "updated", "record": record(row)}

    def record_review(self, record_id: int, request_id: str, review: Review) -> dict:
        with self.connection(write=True) as db:
            return self._record_review(db, record_id, request_id, review)

    def _record_review(self, db, record_id, request_id, review):
        fingerprint = hashlib.sha256(encode([record_id, review.model_dump()]).encode()).hexdigest()
        record_id = resolve_id(db, record_id)
        previous = db.execute("SELECT * FROM review_requests WHERE request_id = ?", (request_id,)).fetchone()
        if previous:
            if previous["fingerprint"] != fingerprint:
                return {"status": "failed", "error": "request_id_conflict"}
            result = json.loads(previous["result"])
            if result.get("deleted") and "record_id" not in result:
                return {**result, "replayed": True}
            result["record_id"] = resolve_id(db, result["record_id"])
            if not db.execute("SELECT 1 FROM knowledge WHERE id = ?", (record_id,)).fetchone():
                result["deleted"] = True
            return {**result, "replayed": True}
        if not db.execute("SELECT 1 FROM knowledge WHERE id = ?", (record_id,)).fetchone():
            return {"status": "not_found"}
        timestamp = now()
        state = db.execute("SELECT * FROM memory_states WHERE record_id = ?", (record_id,)).fetchone()
        serialized = state["card"] if state else None
        rated_reviews = state["rated_reviews"] if state else 0
        rating = recall_rating(review.result, review.assisted, review.effort)
        log = prediction = None
        if rating is not None:
            try:
                card, log, prediction = advance(record_id, serialized, rating, timestamp)
            except ValueError as error:
                return {"status": "failed", "error": str(error)}
            serialized = card.to_json()
            rated_reviews += 1
            db.execute(
                """INSERT INTO memory_states VALUES (?, ?, ?, ?, ?)
                   ON CONFLICT(record_id) DO UPDATE SET card = excluded.card, due_at = excluded.due_at,
                   rated_reviews = excluded.rated_reviews, algorithm = excluded.algorithm""",
                (record_id, serialized, card.due.isoformat(timespec="microseconds"), rated_reviews, encode(ALGORITHM)),
            )
        event = db.execute(
            """INSERT INTO review_events (record_id, occurred_at, result, assisted, effort,
               prompt, answer, rating, predicted_recall, fsrs_log, algorithm)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (record_id, timestamp, review.result, review.assisted, review.effort, review.prompt,
             review.answer, int(rating) if rating else None, prediction,
             log.to_json() if log else None, encode(ALGORITHM) if log else None),
        )
        db.execute("UPDATE knowledge SET last_reviewed_at = ?, last_review_result = ? WHERE id = ?",
                   (timestamp, review.result, record_id))
        if review.result == "correct" and not review.assisted:
            db.execute("UPDATE knowledge SET repeat_priority = 0 WHERE id = ?", (record_id,))
        result = {"status": "reviewed", "record_id": record_id, "event_id": event.lastrowid,
                  "scheduled": rating is not None, "rating": int(rating) if rating else None,
                  "memory": memory_snapshot(serialized, timestamp, rated_reviews)}
        db.execute("INSERT INTO review_requests VALUES (?, ?, ?)", (request_id, fingerprint, encode(result)))
        return {**result, "replayed": False}

    def history(self, record_id: int, *, limit=20, before_encounter_id=None, before_review_id=None):
        with self.connection() as db:
            db.execute("BEGIN")
            record_id = resolve_id(db, record_id)
            point = db.execute("SELECT * FROM knowledge WHERE id = ?", (record_id,)).fetchone()
            if not point:
                return {"status": "not_found"}
            encounters = [dict(row) for row in db.execute(
                """SELECT id, occurred_at, context, source FROM encounters WHERE record_id = ?
                   AND (? IS NULL OR id < ?) ORDER BY id DESC LIMIT ?""",
                (record_id, before_encounter_id, before_encounter_id, limit + 1),
            )]
            reviews = [dict(row) for row in db.execute(
                """SELECT id, occurred_at, result, assisted, effort, prompt, answer, rating,
                   predicted_recall FROM review_events WHERE record_id = ?
                   AND (? IS NULL OR id < ?) ORDER BY id DESC LIMIT ?""",
                (record_id, before_review_id, before_review_id, limit + 1),
            )]
            captured = db.execute("SELECT COUNT(*) FROM encounters WHERE record_id = ?", (record_id,)).fetchone()[0]
            state = db.execute("SELECT * FROM memory_states WHERE record_id = ?", (record_id,)).fetchone()
            return {
                "status": "found", "record": record(point),
                "encounters": encounters[:limit], "reviews": reviews[:limit],
                "next_encounter_before_id": encounters[limit - 1]["id"] if len(encounters) > limit else None,
                "next_review_before_id": reviews[limit - 1]["id"] if len(reviews) > limit else None,
                "encounters_without_history": max(0, point["encounter_count"] - captured),
                "memory": memory_snapshot(state["card"] if state else None, now(), state["rated_reviews"] if state else 0),
                "algorithm": ALGORITHM,
            }

    def learning_preferences(self, language=None, patch: LearnerPreferences | None = None):
        scope = language or "*"
        with self.connection(write=patch is not None) as db:
            row = db.execute("SELECT data, updated_at FROM learner_preferences WHERE language = ?", (scope,)).fetchone()
            current = json.loads(row["data"]) if row else {}
            timestamp = row["updated_at"] if row else None
            if patch is not None:
                current.update(patch.model_dump(exclude_unset=True))
                current = {key: value for key, value in current.items() if value is not None}
                timestamp = now()
                db.execute("INSERT INTO learner_preferences VALUES (?, ?, ?) ON CONFLICT(language) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at",
                           (scope, encode(current), timestamp))
            return {"scope": scope, "preferences": current, "source": "user_stated", "updated_at": timestamp}

    def learning_profile(self, *, language=None, include_variants=False):
        clauses, params = self._filters(language=language, include_variants=include_variants)
        where = " AND ".join(clauses) or "1"
        with self.connection() as db:
            # Use one snapshot for all evidence counts. Summaries never invent a proficiency level.
            db.execute("BEGIN")
            groups = [dict(row) for row in db.execute(
                f"""SELECT language, kind, COUNT(*) AS points, SUM(encounter_count) AS encounters,
                    SUM(status = 'mastered') AS user_marked_mastered FROM knowledge
                    WHERE {where} GROUP BY language, kind ORDER BY language, kind""", params,
            )]
            outcomes = [dict(row) for row in db.execute(
                f"""SELECT language, kind, result, assisted, COUNT(*) AS attempts FROM review_events
                    JOIN knowledge ON knowledge.id = record_id WHERE {where}
                    GROUP BY language, kind, result, assisted ORDER BY language, kind, result, assisted""", params,
            )]
            recurring = [dict(row) for row in db.execute(
                f"""SELECT knowledge.id, title, language, kind, encounter_count, status,
                    (SELECT COUNT(*) FROM review_events e WHERE e.record_id = knowledge.id
                     AND e.rating = 1) AS unsuccessful_recalls FROM knowledge
                    WHERE {where} AND status = 'new' AND (encounter_count > 1 OR EXISTS
                        (SELECT 1 FROM review_events e WHERE e.record_id = knowledge.id AND e.rating = 1))
                    ORDER BY unsuccessful_recalls DESC, encounter_count DESC, last_seen_at DESC LIMIT 10""", params,
            )]
            evaluation = dict(db.execute(
                f"""SELECT COUNT(*) AS predictions, AVG((predicted_recall - (result = 'correct')) *
                    (predicted_recall - (result = 'correct'))) AS brier_score
                    FROM review_events JOIN knowledge ON knowledge.id = record_id
                    WHERE {where} AND rating IS NOT NULL AND predicted_recall IS NOT NULL""", params,
            ).fetchone())
            preferences = [dict(row) for row in db.execute(
                "SELECT language, data, updated_at FROM learner_preferences WHERE ? IS NULL OR language = ? OR language = '*' ORDER BY language",
                (language, language),
            )]
            for item in preferences:
                item["preferences"] = json.loads(item.pop("data"))
                item["source"] = "user_stated"
            settings = self._settings(db)
            explanation_language = settings["first_language"]
            explanation_source = "first_language" if explanation_language else None
            for scope in ("*", language):
                if scope is None:
                    continue
                match = next((item for item in preferences if item["language"] == scope), None)
                if match and match["preferences"].get("explanation_language"):
                    explanation_language = match["preferences"]["explanation_language"]
                    explanation_source = "global_preference" if scope == "*" else "language_preference"
            rated = db.execute(
                f"""SELECT COUNT(*) FROM review_events JOIN knowledge ON knowledge.id = record_id
                    WHERE {where} AND rating IS NOT NULL""", params,
            ).fetchone()[0]
            return {
                "scope": "Observed learning interactions only; not an overall proficiency assessment",
                "language": language, "groups": groups, "review_outcomes": outcomes,
                "recurring_points": recurring, "preferences": preferences,
                "language_preferences": {
                    "first_language": settings["first_language"],
                    "needs_first_language_confirmation": settings["first_language"] is None,
                    "explanation_language": explanation_language,
                    "explanation_source": explanation_source,
                },
                "rated_reviews": rated, "evidence_status": "observed_practice" if rated else "not_assessed",
                "prediction_evaluation": evaluation, "algorithm": ALGORITHM,
            }

    def delete(self, record_id: int) -> dict:
        with self.connection(write=True) as db:
            record_id = resolve_id(db, record_id)
            identifiers = {record_id, *(row[0] for row in db.execute(
                "SELECT old_id FROM merged_words WHERE record_id = ?", (record_id,)))}
            # Prune optional page metadata before committing the actual deletion.
            # A failed sidecar write must never report failure for an already-gone word.
            from ui_state import HistoryViewState
            state = HistoryViewState(self.path.with_suffix(self.path.suffix + ".ui-state.json"))
            for identifier in identifiers:
                state.forget_record("local", identifier)
            # Keep anonymous receipts so retries cannot recreate the word. Also
            # scrub payloads left by a deletion performed by an earlier release.
            for row in db.execute("SELECT request_id, results FROM save_requests").fetchall():
                before = json.loads(row["results"])
                after = deleted_capture_results(before, identifiers)
                if before != after:
                    db.execute("UPDATE save_requests SET results = ? WHERE request_id = ?", (encode(after), row["request_id"]))
            for row in db.execute("SELECT request_id, result FROM review_requests").fetchall():
                if json.loads(row["result"]).get("record_id") in identifiers:
                    db.execute("UPDATE review_requests SET result = ? WHERE request_id = ?",
                               (encode(deleted_review_result()), row["request_id"]))
            for row in db.execute("SELECT scope FROM export_receipts").fetchall():
                if scoped_receipt(row["scope"], identifiers):
                    db.execute("DELETE FROM export_receipts WHERE scope = ?", (row["scope"],))
            sessions = [row[0] for row in db.execute("SELECT DISTINCT session_id FROM study_items WHERE record_id = ?", (record_id,))]
            removed = db.execute("DELETE FROM knowledge WHERE id = ?", (record_id,))
            for session in sessions:
                if db.execute("SELECT 1 FROM study_items WHERE session_id = ?", (session,)).fetchone():
                    db.execute("UPDATE study_sessions SET version = version + 1, updated_at = ? WHERE id = ?", (now(), session))
                else:
                    db.execute("DELETE FROM study_sessions WHERE id = ?", (session,))
            return {"status": "deleted" if removed.rowcount else "not_found", "id": record_id}
