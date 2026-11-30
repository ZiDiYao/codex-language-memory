const DAY = 86_400_000;
export const ACTIVITY_BASELINE_DAYS = 30;

function dateValue(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new TypeError("Invalid activity date");
  const milliseconds = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(milliseconds) || new Date(milliseconds).toISOString().slice(0, 10) !== value)
    throw new TypeError("Invalid activity date");
  return milliseconds;
}

function indexDays(days) {
  if (!Array.isArray(days)) throw new TypeError("Invalid activity days");
  const indexed = new Map();
  for (const day of days) {
    dateValue(day?.date);
    const quizzes = day.quiz_count === undefined ? 0 : day.quiz_count;
    if (!Number.isSafeInteger(day.learning_count) || day.learning_count < 0
        || !Number.isSafeInteger(quizzes) || quizzes < 0 || !Number.isSafeInteger(day.learning_count + quizzes) || indexed.has(day.date))
      throw new TypeError("Invalid activity day");
    indexed.set(day.date, day);
  }
  return indexed;
}

const learningActivity = (day) => day.learning_count + (day.quiz_count === undefined ? 0 : day.quiz_count);

/**
 * Color compares encounters plus actual quiz answers with the preceding 30 calendar
 * days that had learning. Idle days and future dates do not dilute the baseline.
 * The current day never contributes to its own baseline. API scores and counts
 * remain untouched; an initial active day has a neutral level until history exists.
 */
export function relativeActivityDays(days, today, { history = [] } = {}) {
  const todayAt = dateValue(today);
  const indexed = indexDays(history);
  const displayed = indexDays(days);
  // Displayed evidence is authoritative if the lookback overlaps the calendar.
  for (const [date, day] of displayed) indexed.set(date, day);
  const candidates = [...indexed.values()].filter((day) => learningActivity(day) > 0 && dateValue(day.date) < todayAt);

  return days.map((day) => {
    const at = dateValue(day.date), future = at > todayAt;
    if (future) return { ...day, future: true, level: 0, baseline: null, relative: null };
    const preceding = candidates.filter((candidate) => {
      const previous = dateValue(candidate.date);
      return previous >= at - ACTIVITY_BASELINE_DAYS * DAY && previous < at;
    });
    const activity = learningActivity(day);
    const baseline = preceding.length ? preceding.reduce((sum, item) => sum + learningActivity(item), 0) / preceding.length : null;
    const relative = baseline === null ? null : activity / baseline;
    const level = activity === 0 ? 0 : relative === null ? 2 :
      relative < .5 ? 1 : relative < 1 ? 2 : relative < 1.25 ? 3 : 4;
    return { ...day, future: false, level, baseline, relative };
  });
}
