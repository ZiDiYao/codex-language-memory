"""Remove point payloads while retaining anonymous retry protection."""

import copy
import json


def deleted_capture_results(results, identifiers):
    return [({"index": item["index"], "status": "deleted", "deleted": True}
             if item.get("id") in identifiers else item) for item in results]


def deleted_review_result():
    return {"status": "deleted", "deleted": True}


def scoped_receipt(scope, identifiers):
    try:
        value = json.loads(scope)
        return isinstance(value, dict) and bool(set(value.get("record_ids") or []) & identifiers)
    except (ValueError, TypeError):
        return False


def scrub_import_archive(snapshot, result, identifier):
    """Drop only rows mapped to this cloud point, including legacy local aliases."""
    local_ids = {int(key) for key, value in result.get("point_id_map", {}).items() if value == identifier}
    if not local_ids:
        return None
    snapshot, result = copy.deepcopy(snapshot), copy.deepcopy(result)
    tables = snapshot.get("tables", {})
    encounters = {row["id"] for row in tables.get("encounters", []) if row.get("record_id") in local_ids}
    reviews = {row["id"] for row in tables.get("review_events", []) if row.get("record_id") in local_ids}
    sessions = {row["session_id"] for row in tables.get("study_items", []) if row.get("record_id") in local_ids}
    for name in ("knowledge", "encounters", "review_events", "memory_states", "study_items"):
        tables[name] = [row for row in tables.get(name, [])
                        if row.get("id" if name == "knowledge" else "record_id") not in local_ids]
    retained_sessions = {row["session_id"] for row in tables.get("study_items", [])}
    empty_sessions = sessions - retained_sessions
    tables["study_sessions"] = [row for row in tables.get("study_sessions", []) if row.get("id") not in empty_sessions]
    tables["study_answers"] = [row for row in tables.get("study_answers", []) if row.get("session_id") not in empty_sessions]
    tables["export_receipts"] = [row for row in tables.get("export_receipts", [])
                                 if not scoped_receipt(row.get("scope"), local_ids)]
    for name, removed in (("point_id_map", local_ids), ("encounter_id_map", encounters), ("review_id_map", reviews)):
        result[name] = {key: value for key, value in result.get(name, {}).items() if int(key) not in removed}
    result["conflicts"] = [row for row in result.get("conflicts", [])
                           if row.get("cloud_id") != identifier and row.get("local_id") not in local_ids]
    return snapshot, result
