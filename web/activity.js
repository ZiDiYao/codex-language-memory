const eventKinds = new Set(["button", "pronunciation"]);
const batchSize = 20;
const maxQueued = 100;
const maxEventAge = 4 * 60 * 1000;

function browserTimezone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; }
  catch { return "UTC"; }
}

export function activityEventId(crypto = globalThis.crypto) {
  if (typeof crypto?.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = [...bytes].map((value) => value.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Only explicitly marked study controls count; targets and their text never leave the page. */
export function isStudyClick(event) {
  if (event?.isTrusted !== true || typeof event.target?.closest !== "function") return false;
  if (event.target.closest("[data-activity-ignore], .entry-listen")) return false;
  const control = event.target.closest('button, input[type="checkbox"], summary, [role="option"]');
  return !!control && !control.disabled && !control.closest("[inert]") &&
    !!control.closest("[data-study-activity]");
}

/** Memory-only, best-effort event batches. This never calls a model or stores note content. */
export class ActivityController {
  constructor({ request, canUse = () => true, getSource = () => 0, timezone = browserTimezone, onData = () => {},
    onLoading = () => {}, onError = () => {}, onClear = () => {},
    now = () => Date.now(), uuid = activityEventId,
    schedule = (callback, delay) => globalThis.setTimeout(callback, delay),
    cancel = (timer) => globalThis.clearTimeout(timer), batchDelay = 10000, cacheLifetime = 60000, writeWaitMs = 2000 }) {
    Object.assign(this, { request, canUse, getSource, timezone, onData, onLoading, onError, onClear,
      now, uuid, schedule, cancel, batchDelay, cacheLifetime, writeWaitMs });
    this.generation = 0;
    this.readVersion = 0;
    this.queue = [];
    this.opened = false;
    this.cache = null;
    this.selectedYear = null;
    this.cachedYear = null;
    this.pendingRead = null;
    this.pendingScope = null;
    this.writing = false;
    this.writeSettled = null;
    this.writeWaiters = new Set();
    this.timer = null;
    this.eventRevision = this.dataRevision = 0;
  }

  currentYear(timezone = this.timezone()) {
    return Number(new Intl.DateTimeFormat("en", { year: "numeric", timeZone: timezone }).format(new Date(this.now())));
  }

  selectYear(year) {
    if (!Number.isInteger(year) || year < 1970 || year > this.currentYear()) return Promise.resolve(false);
    if (year === this.selectedYear && this.pendingRead) return this.pendingRead;
    this.selectedYear = year;
    ++this.readVersion;
    this.cache = null;
    this.cachedYear = null;
    this.pendingRead = null;
    this.pendingScope = null;
    this.onClear({ preserveYears: true, year });
    return this.refresh();
  }

  record(kind) {
    if (!eventKinds.has(kind) || !this.canUse() || this.queue.length >= maxQueued) return false;
    let event;
    try { event = { event_id: this.uuid(), kind, occurred_at: new Date(this.now()).toISOString() }; }
    catch { return false; }
    this.queue.push(event);
    ++this.eventRevision;
    this.scheduleBatch();
    return true;
  }

  scheduleBatch() {
    if (this.timer !== null || this.writing || !this.queue.length || !this.canUse()) return;
    const generation = this.generation;
    this.timer = this.schedule(() => {
      this.timer = null;
      if (generation === this.generation) void this.flush();
    }, this.batchDelay);
  }

  async flush() {
    if (this.writing || !this.canUse()) return false;
    if (this.timer !== null) { this.cancel(this.timer); this.timer = null; }
    const generation = this.generation;
    const cutoff = this.now() - maxEventAge;
    this.queue = this.queue.filter((event) => Date.parse(event.occurred_at) >= cutoff);
    const events = this.queue.splice(0, batchSize);
    if (!events.length) return false;
    this.writing = true;
    let settle;
    const writing = this.writeSettled = new Promise((resolve) => { settle = resolve; });
    try {
      await this.request("activity/events", { events });
      if (generation !== this.generation || !this.canUse()) return false;
      this.markDirty();
      return true;
    } catch { return false; } // Interaction delivery must never interrupt learning or retry under another account.
    finally {
      settle();
      if (generation === this.generation && this.writeSettled === writing) {
        this.writing = false;
        this.writeSettled = null;
        this.scheduleBatch();
      }
    }
  }

  async settleBeforeRead(generation, version) {
    let waiting = true, timer, cancelWait;
    const active = () => waiting && generation === this.generation && version === this.readVersion && this.canUse();
    const canceled = new Promise((resolve) => {
      cancelWait = () => resolve(false);
      this.writeWaiters.add(cancelWait);
    });
    const timeout = new Promise((_, reject) => {
      timer = globalThis.setTimeout(() => reject(new Error("activityUnavailable")), this.writeWaitMs);
    });
    const delivery = (async () => {
      if (this.writeSettled) await this.writeSettled;
      if (!active()) return false;
      if (this.queue.length) await this.flush();
      return active();
    })();
    try { return await Promise.race([delivery, canceled, timeout]); }
    finally {
      waiting = false;
      globalThis.clearTimeout(timer);
      this.writeWaiters.delete(cancelWait);
    }
  }

  scope() {
    const timezone = this.timezone();
    const currentYear = this.currentYear(timezone);
    const year = this.selectedYear == null || this.selectedYear > currentYear ? currentYear : this.selectedYear;
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(this.now()));
    return { timezone, year, day, source: this.getSource() };
  }

  cacheMatches(scope) {
    return !!this.cache && this.cachedTimezone === scope.timezone && this.cachedYear === scope.year && this.cachedSource === scope.source;
  }

  fresh(scope) {
    const age = this.now() - this.cachedAt;
    return this.cacheMatches(scope) && this.cachedDay === scope.day && this.cacheLifetime > 0 && age >= 0 && age < this.cacheLifetime;
  }

  pendingMatches(scope) {
    return !!this.pendingRead && this.pendingScope?.timezone === scope.timezone && this.pendingScope?.year === scope.year
      && this.pendingScope?.source === scope.source && this.pendingScope?.day === scope.day && this.pendingScope?.dataRevision === this.dataRevision;
  }

  markDirty() { ++this.dataRevision; this.cachedAt = -Infinity; }

  /** Observe confirmed changes only; opening controls and editing practice are not activity. */
  observeResult(action, data) {
    let changed = action === "quiz/answer" && data?.newly_accepted === true || action === "points/delete" && data?.status === "deleted";
    if (action === "changes/read" && (typeof data?.content === "string" || Number.isSafeInteger(data?.content))) {
      const source = this.getSource();
      changed = this.observedSource === source && this.observedContent !== undefined && this.observedContent !== data.content;
      this.observedSource = source;
      this.observedContent = data.content;
    }
    if (changed) { this.markDirty(); void this.prefetch(); }
    return changed;
  }

  clearMismatchedCache(scope) {
    if (this.cache && !this.cacheMatches(scope)) {
      this.cache = null;
      this.cachedYear = null;
      this.onClear();
    }
  }

  /** Background preparation is read-only; genuine event delivery stays on open. */
  prefetch() {
    if (!this.canUse()) return Promise.resolve(false);
    const scope = this.scope();
    this.clearMismatchedCache(scope);
    if (this.pendingMatches(scope)) return this.pendingRead;
    if (this.fresh(scope)) return Promise.resolve(true);
    return this.refresh({ background: true, flushEvents: false });
  }

  open() {
    this.opened = true;
    if (!this.canUse()) { this.onClear(); return Promise.resolve(false); }
    const scope = this.scope();
    this.clearMismatchedCache(scope);
    const cached = this.cacheMatches(scope);
    if (cached) this.onData(this.cache);
    const needsDelivery = !!this.queue.length || !!this.writeSettled;
    if (this.pendingMatches(scope) && (!needsDelivery || this.pendingScope.flushEvents && this.pendingScope.eventRevision === this.eventRevision)) {
      const wasBackground = !this.pendingScope.foreground;
      this.pendingScope.foreground = true;
      if (!cached && wasBackground) this.onLoading(true);
      return this.pendingRead;
    }
    if (!needsDelivery && this.fresh(scope)) return Promise.resolve(true);
    return this.refresh();
  }

  refresh({ background = false, flushEvents = true } = {}) {
    if (!this.canUse()) { if (!background) this.onClear(); return Promise.resolve(false); }
    const generation = this.generation;
    const version = ++this.readVersion;
    const scope = { ...this.scope(), flushEvents, eventRevision: this.eventRevision, dataRevision: this.dataRevision, foreground: !background };
    const { timezone, year, source, day } = scope;
    const current = () => generation === this.generation && version === this.readVersion && source === this.getSource() && this.canUse();
    this.clearMismatchedCache(scope);
    this.selectedYear = year;
    if (this.opened && !background && !this.cacheMatches(scope)) this.onLoading(true);
    const reading = (async () => {
      await Promise.resolve();
      try {
        if (!current()) return false;
        if (flushEvents && !(await this.settleBeforeRead(generation, version))) return false;
        if (!current()) return false;
        const dataRevision = scope.dataRevision = this.dataRevision;
        const data = await this.request("activity/read", { timezone, year });
        if (!current()) return false;
        if (!data || data.timezone !== timezone || !Array.isArray(data.days))
          throw new Error("activityUnavailable");
        const legacy = data.year == null && data.days.length === 182;
        const length = (Date.UTC(year + 1, 0, 1) - Date.UTC(year, 0, 1)) / 86400000;
        if (legacy ? year !== this.currentYear() || data.end_date?.slice(0, 4) !== String(year)
          : data.year !== year || data.days.length !== length || data.start_date !== `${year}-01-01` || data.end_date !== `${year}-12-31`)
          throw new Error(legacy ? "activityYearUnavailable" : "activityUnavailable");
        this.cache = data;
        this.cachedTimezone = timezone;
        this.cachedYear = year;
        this.cachedSource = source;
        this.cachedDay = day;
        this.cachedAt = dataRevision === this.dataRevision ? this.now() : -Infinity;
        if (this.opened || background) this.onData(data);
        return true;
      } catch (error) {
        if (current() && this.opened && scope.foreground)
          this.onError(new Error(error?.message === "activityYearUnavailable" ? "activityYearUnavailable" : "activityUnavailable"));
        return false;
      } finally {
        if (generation === this.generation && version === this.readVersion && source === this.getSource()) {
          this.pendingRead = null;
          this.pendingScope = null;
          if (this.opened) this.onLoading(false);
        }
      }
    })();
    this.pendingRead = reading;
    this.pendingScope = scope;
    return reading;
  }

  close() { this.opened = false; this.onLoading(false); }
  relabel() { if (this.canUse() && this.cacheMatches(this.scope())) this.onData(this.cache); }

  invalidate() {
    ++this.generation;
    ++this.readVersion;
    if (this.timer !== null) this.cancel(this.timer);
    this.timer = null;
    this.queue = [];
    this.cache = null;
    this.selectedYear = null;
    this.cachedYear = null;
    this.pendingRead = null;
    this.pendingScope = null;
    this.writing = false;
    this.writeSettled = null;
    this.eventRevision = this.dataRevision = 0;
    this.observedContent = this.observedSource = undefined;
    for (const cancelWait of this.writeWaiters) cancelWait();
    this.writeWaiters.clear();
    this.opened = false;
    this.onLoading(false);
    this.onClear();
  }
}
