/** Remove retained point payloads without letting old retries recreate them. */
export function deletedCaptureResults(results, ids) {
  return results.map(item => ids.has(item.id)
    ? { index: item.index, status: 'deleted', deleted: true } : item);
}

function scopedReceipt(scope, ids) {
  try {
    const value = JSON.parse(scope);
    return Array.isArray(value?.record_ids) && value.record_ids.some(id => ids.has(id));
  } catch { return false; }
}

export function scrubImportArchive(snapshot, result, id) {
  const localIds = new Set(Object.entries(result.point_id_map ?? {}).filter(([, cloud]) => cloud === id).map(([local]) => Number(local)));
  if (!localIds.size) return null;
  snapshot = structuredClone(snapshot); result = structuredClone(result);
  const tables = snapshot.tables ?? {};
  const encounters = new Set((tables.encounters ?? []).filter(row => localIds.has(row.record_id)).map(row => row.id));
  const reviews = new Set((tables.review_events ?? []).filter(row => localIds.has(row.record_id)).map(row => row.id));
  const sessions = new Set((tables.study_items ?? []).filter(row => localIds.has(row.record_id)).map(row => row.session_id));
  for (const name of ['knowledge', 'encounters', 'review_events', 'memory_states', 'study_items'])
    tables[name] = (tables[name] ?? []).filter(row => !localIds.has(row[name === 'knowledge' ? 'id' : 'record_id']));
  const retained = new Set((tables.study_items ?? []).map(row => row.session_id));
  const empty = new Set([...sessions].filter(session => !retained.has(session)));
  tables.study_sessions = (tables.study_sessions ?? []).filter(row => !empty.has(row.id));
  tables.study_answers = (tables.study_answers ?? []).filter(row => !empty.has(row.session_id));
  tables.export_receipts = (tables.export_receipts ?? []).filter(row => !scopedReceipt(row.scope, localIds));
  for (const [name, removed] of [['point_id_map', localIds], ['encounter_id_map', encounters], ['review_id_map', reviews]])
    result[name] = Object.fromEntries(Object.entries(result[name] ?? {}).filter(([key]) => !removed.has(Number(key))));
  result.conflicts = (result.conflicts ?? []).filter(row => row.cloud_id !== id && !localIds.has(row.local_id));
  return { snapshot, result };
}
