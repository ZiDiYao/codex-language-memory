const filterFields = new Set(["keyword", "kind", "scene", "language", "status", "favorite", "include_variants", "needs_enrichment",
  "date_field", "start_at", "end_at", "min_encounters", "max_encounters", "viewed"]);
const integer = (value, minimum = 0) => Number.isSafeInteger(value) && value >= minimum;
const copy = (value) => JSON.parse(JSON.stringify(value));
function withoutRecord(state, id) {
  const view = state.view;
  const expanded = view.expanded_ids.filter((item) => item !== id);
  if (view.anchor_id !== id && expanded.length === view.expanded_ids.length) return state;
  return { ...state, view: { ...view, expanded_ids: expanded,
    ...(view.anchor_id === id ? { anchor_id: null, anchor_top: 0 } : {}) } };
}
function withoutRecords(state, identifiers) {
  for (const id of identifiers) state = withoutRecord(state, id);
  return state;
}
function utcInstant(value) {
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?(?:Z|\+00:00)$/.exec(value);
  if (!match || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 19) !== match[1]) return null;
  return `${match[1]}.${(match[2] ?? "").padEnd(6, "0")}+00:00`;
}

export function historyFilterKey(filters) {
  if (!filters || typeof filters !== "object" || Array.isArray(filters) || Object.keys(filters).some((key) => !filterFields.has(key))) return null;
  for (const [key, value] of Object.entries(filters)) {
    if (["include_variants", "needs_enrichment", "favorite", "viewed"].includes(key)) {
      if (typeof value !== "boolean") return null;
    } else if (["min_encounters", "max_encounters"].includes(key)) {
      if (!integer(value, 1)) return null;
    } else if (typeof value !== "string") return null;
    if (key === "date_field" && !["created_at", "last_seen_at"].includes(value)) return null;
    if (["start_at", "end_at"].includes(key) && !utcInstant(value)) return null;
  }
  if (filters.min_encounters != null && filters.max_encounters != null && filters.min_encounters > filters.max_encounters) return null;
  if (filters.start_at && filters.end_at && utcInstant(filters.start_at) >= utcInstant(filters.end_at)) return null;
  const key = JSON.stringify(filters);
  return key.length <= 1500 ? key : null;
}

export function validHistoryState(value) {
  if (!value || typeof value !== "object" || typeof value.filter_key !== "string" || value.filter_key.length > 1500) return false;
  let keyed;
  try { keyed = JSON.parse(value.filter_key); } catch { return false; }
  if (historyFilterKey(keyed) !== value.filter_key) return false;
  const semantic = (filters) => {
    if (!filters || typeof filters !== "object" || Array.isArray(filters) || Object.keys(filters).some((key) => !filterFields.has(key))) return null;
    return JSON.stringify(Object.entries(filters).filter(([key, item]) => item != null && item !== "" &&
      !(["include_variants", "needs_enrichment"].includes(key) && item === false) &&
      !(key === "date_field" && item === "last_seen_at"))
      .map(([key, item]) => [key, ["start_at", "end_at"].includes(key) ? utcInstant(item) : item])
      .sort(([a], [b]) => a.localeCompare(b)));
  };
  if (semantic(value.filters) === null || semantic(value.filters) !== semantic(keyed)) return false;
  const view = value.view;
  return !!view && typeof view === "object" && (view.anchor_id === null || integer(view.anchor_id, 1)) &&
    Number.isFinite(view.anchor_top) && Number.isFinite(view.scroll_y) && view.scroll_y >= 0 && integer(view.loaded_count, 1) &&
    view.loaded_count <= 2000 && Array.isArray(view.expanded_ids) && view.expanded_ids.length <= 100 &&
    view.expanded_ids.every((id) => integer(id, 1)) && integer(view.latest_point_id);
}

function bounded(promise, milliseconds, fallback = null) {
  let timer;
  return Promise.race([Promise.resolve(promise).catch(() => fallback), new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), milliseconds);
  })]).finally(() => clearTimeout(timer));
}

/** Website-only storage. Identity is hashed; notes and authentication are never stored. */
export function createBrowserHistoryStorage({ apiBaseUrl, issuer, subject, storage, crypto = globalThis.crypto }) {
  const entries = new Map();
  const forgotten = new Set();
  let operations = Promise.resolve();
  let lastKey = null, loaded;
  const scope = (async () => {
    try {
      const identity = JSON.stringify([new URL(apiBaseUrl).origin, issuer, subject]);
      if (typeof issuer !== "string" || typeof subject !== "string" || !subject) return null;
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity));
      return "sayrove.history.v1." + [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    } catch { return null; }
  })();
  const getStorage = () => { try { return storage === undefined ? globalThis.localStorage : storage; } catch { return null; } };
  const hydrate = () => loaded ??= (async () => {
    try {
      const key = await scope, raw = key && getStorage()?.getItem(key);
      if (!raw || raw.length > 100000) return;
      const data = JSON.parse(raw);
      if (!Array.isArray(data.entries) || data.entries.length > 12) return;
      for (const state of data.entries) if (validHistoryState(state))
        entries.set(state.filter_key, withoutRecords(copy(state), forgotten));
      if (entries.has(data.last_key)) lastKey = data.last_key;
    } catch { /* A blocked or unavailable store keeps an isolated in-memory view. */ }
  })();
  const persist = async (isCurrent) => {
    try {
      const key = await scope, target = getStorage();
      if (!isCurrent() || !key || !target) return false;
      target.setItem(key, JSON.stringify({ last_key: lastKey, entries: [...entries.values()] }));
      return true;
    } catch { return false; /* Keep the memory copy without claiming a durable save. */ }
  };
  return {
    async read({ filter_key } = {}) {
      await operations.catch(() => {});
      await hydrate();
      const state = entries.get(filter_key ?? lastKey);
      return state ? copy(withoutRecords(state, forgotten)) : { filter_key: null, filters: null, view: null };
    },
    write(state, { isCurrent = () => true } = {}) {
      if (!validHistoryState(state)) return Promise.resolve(null);
      const snapshot = copy(state);
      const write = async () => {
        if (!isCurrent()) return false;
        await hydrate();
        if (!isCurrent()) return false;
        const next = withoutRecords(snapshot, forgotten);
        entries.delete(next.filter_key);
        entries.set(next.filter_key, next);
        lastKey = next.filter_key;
        while (entries.size > 12) entries.delete(entries.keys().next().value);
        return await persist(isCurrent) ? copy(next) : false;
      };
      operations = operations.then(write, write);
      return operations;
    },
    forgetRecord(id, { isCurrent = () => true } = {}) {
      if (!integer(id, 1) || !isCurrent()) return Promise.resolve(false);
      forgotten.add(id);
      const forget = async () => {
        if (!isCurrent()) return false;
        await hydrate();
        if (!isCurrent()) return false;
        for (const [key, state] of entries) entries.set(key, withoutRecords(state, forgotten));
        return persist(isCurrent);
      };
      operations = operations.then(forget, forget);
      return operations;
    },
  };
}

/** A creation watermark is acknowledged only after a successful open/restore. */
export class HistoryPosition {
  constructor({ storage, getFilters, capture, restore, canUse = () => true, readTimeout = 1200 }) {
    Object.assign(this, { storage, getFilters, capture, restore, canUse, readTimeout });
    this.generation = this.restoreVersion = 0;
    this.latestPointId = 0;
    this.acknowledgedPointId = null;
    this.activeFilters = null;
    this.views = new Map();
    this.writes = Promise.resolve();
    this.writeVersions = new Map();
    this.forgottenRecords = new Set();
    this.pending = null;
  }

  get restoring() { return !!this.pending; }
  observe(value) { if (integer(value)) this.latestPointId = Math.max(this.latestPointId, value); }
  committed(filters) { if (historyFilterKey(filters)) this.activeFilters = copy(filters); }

  snapshot() {
    if (!this.activeFilters) return null;
    const filters = copy(this.activeFilters);
    const state = { filter_key: historyFilterKey(filters), filters, view: {
      ...this.capture(), latest_point_id: this.acknowledgedPointId ?? this.latestPointId,
    } };
    return validHistoryState(state) ? withoutRecords(state, this.forgottenRecords) : null;
  }

  save({ force = false } = {}) {
    if (!this.canUse() || (this.restoring && !force)) return this.writes;
    const state = this.snapshot();
    if (!state) return this.writes;
    this.views.set(state.filter_key, copy(state));
    const generation = this.generation, version = (this.writeVersions.get(state.filter_key) ?? 0) + 1;
    this.writeVersions.set(state.filter_key, version);
    this.writes = this.writes.then(async () => {
      if (generation !== this.generation || !this.canUse() || this.writeVersions.get(state.filter_key) !== version) return false;
      try { const saved = await this.storage.write(state); return saved !== false && generation === this.generation; } catch { return false; }
    });
    return this.writes;
  }

  flush() { return bounded(this.save(), 1000, false); }

  forgetRecord(id) {
    if (!integer(id, 1)) return Promise.resolve(false);
    this.cancelRestore();
    this.forgottenRecords.add(id);
    const generation = this.generation, storage = this.storage;
    const isCurrent = () => generation === this.generation && this.canUse();
    const changed = new Map();
    for (const [key, state] of this.views) {
      const next = withoutRecord(state, id);
      if (next === state) continue;
      this.views.set(key, next);
      const version = (this.writeVersions.get(key) ?? 0) + 1;
      this.writeVersions.set(key, version);
      changed.set(key, version);
    }
    const forget = async () => {
      if (!isCurrent()) return false;
      let complete = true;
      for (const [key, version] of changed) {
        if (!isCurrent()) return false;
        // A newer queued save owns this scope and has already been sanitized.
        if (this.writeVersions.get(key) !== version) continue;
        try { if (await storage.write(copy(this.views.get(key)), { isCurrent }) === false) complete = false; }
        catch { complete = false; }
      }
      if (!isCurrent()) return false;
      if (typeof storage.forgetRecord === "function") {
        try { if (await storage.forgetRecord(id, { isCurrent }) === false) complete = false; }
        catch { complete = false; }
      }
      return isCurrent() && complete;
    };
    this.writes = this.writes.then(forget, forget);
    return this.writes;
  }

  resume({ initial = false, contentVersion } = {}) {
    if (this.pending) return this.pending;
    if (!this.canUse()) return Promise.resolve(false);
    const generation = this.generation, version = ++this.restoreVersion, latest = this.latestPointId;
    const isCurrent = () => generation === this.generation && version === this.restoreVersion && this.canUse();
    const restoring = (async () => {
      await Promise.resolve();
      const currentFilters = this.activeFilters ?? this.getFilters();
      const key = historyFilterKey(currentFilters);
      let saved = initial ? null : this.views.get(key);
      if (!saved) saved = await bounded(this.storage.read(initial ? {} : { filter_key: key }), this.readTimeout);
      if (!isCurrent()) return false;
      if (!validHistoryState(saved)) saved = null;
      else saved = withoutRecords({ ...saved, filters: JSON.parse(saved.filter_key) }, this.forgottenRecords);
      const filters = initial && saved ? saved.filters : currentFilters;
      if (!initial && saved?.filter_key !== key) saved = null;
      const baseline = Math.max(this.acknowledgedPointId ?? 0, saved?.view.latest_point_id ?? 0,
        this.acknowledgedPointId === null && !saved ? latest : 0);
      const toTop = latest > baseline;
      const completed = await this.restore({ state: saved, filters: copy(filters), initial, toTop, isCurrent, contentVersion });
      if (!completed || !isCurrent()) return false;
      this.acknowledgedPointId = Math.max(baseline, latest);
      this.save({ force: true });
      return true;
    })().catch(() => false).finally(() => { if (this.pending === restoring) this.pending = null; });
    this.pending = restoring;
    return restoring;
  }

  cancelRestore() { ++this.restoreVersion; this.pending = null; }

  invalidate() {
    ++this.generation;
    this.cancelRestore();
    this.activeFilters = null;
    this.acknowledgedPointId = null;
    this.latestPointId = 0;
    this.views.clear();
    this.writeVersions.clear();
    this.forgottenRecords.clear();
    this.writes = Promise.resolve();
  }
}
