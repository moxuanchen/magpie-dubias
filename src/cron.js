export const defaultCron = '0 8,12,18 * * *';

const minuteMs = 60_000;
const hourMs = 60 * minuteMs;
const dayMs = 24 * hourMs;
const beijingOffset = 8 * hourMs;
const limits = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];

function parseField(value, [min, max]) {
  const values = new Set();
  for (const item of value.split(',')) {
    const match = /^(\*|\d{1,2})(?:-(\d{1,2}))?(?:\/(\d{1,2}))?$/.exec(item);
    if (!match) return null;
    const [, first, last, stride] = match;
    if (first === '*' && last !== undefined) return null;
    const step = stride === undefined ? 1 : Number(stride);
    const start = first === '*' ? min : Number(first);
    const end = last !== undefined ? Number(last) : (first === '*' || stride !== undefined ? max : start);
    if (step < 1 || start < min || end > max || start > end) return null;
    for (let n = start; n <= end; n += step) {
      values.add(max === 7 && n === 7 ? 0 : n);
    }
  }
  return values;
}

export function parseCron(expression) {
  if (typeof expression !== 'string' || expression.length > 128) return null;
  const trimmed = expression.trim();
  if (!trimmed) return null;
  const parts = trimmed.split(/\s+/);
  if (parts.length !== limits.length) return null;
  const parsed = parts.map((part, i) => parseField(part, limits[i]));
  if (!parsed.every(Boolean)) return null;
  const [minutes, hours, days, months, weekdays] = parsed;
  const descending = (a, b) => b - a;
  const ascending = (a, b) => a - b;
  return {
    minutes: [...minutes].sort(descending),
    minutesAsc: [...minutes].sort(ascending),
    hours: [...hours].sort(descending),
    hoursAsc: [...hours].sort(ascending),
    days,
    months,
    weekdays,
    eitherDay: !parts[2].startsWith('*') && !parts[4].startsWith('*'),
  };
}

function formatBeijingSlot(localMs) {
  return `${new Date(localMs).toISOString().slice(0, 16)}:00+08:00`;
}

function dayMatches(cron, date) {
  if (!cron.months.has(date.getUTCMonth() + 1)) return false;
  const monthDay = cron.days.has(date.getUTCDate());
  const weekDay = cron.weekdays.has(date.getUTCDay());
  return cron.eitherDay ? (monthDay || weekDay) : (monthDay && weekDay);
}

export function currentSlot(now, expression = defaultCron, since = -Infinity) {
  const cron = parseCron(expression);
  const localNow = now + beijingOffset;
  if (!cron || !Number.isFinite(localNow)) return null;
  const earliest = Math.max(since + beijingOffset, localNow - 8 * 366 * dayMs);
  for (let day = Math.floor(localNow / dayMs) * dayMs; day + dayMs > earliest; day -= dayMs) {
    const date = new Date(day);
    if (!dayMatches(cron, date)) continue;
    for (const hour of cron.hours) {
      const hourStart = day + hour * hourMs;
      const minute = cron.minutes.find(value => hourStart + value * minuteMs <= localNow);
      if (minute === undefined) continue;
      const slot = hourStart + minute * minuteMs;
      return slot >= earliest ? formatBeijingSlot(slot) : null;
    }
  }
  return null;
}

export function nextSlots(now, expression, count = 3) {
  const cron = parseCron(expression);
  const localNow = now + beijingOffset;
  if (!cron || !Number.isFinite(localNow) || count <= 0) return [];
  const results = [];
  const startMinute = Math.floor(localNow / minuteMs) * minuteMs + minuteMs;
  const startDay = Math.floor(startMinute / dayMs) * dayMs;
  const maxDays = 366 * 4;
  for (let offset = 0; offset < maxDays && results.length < count; offset++) {
    const day = startDay + offset * dayMs;
    const date = new Date(day);
    if (!dayMatches(cron, date)) continue;
    for (const hour of cron.hoursAsc) {
      const hourStart = day + hour * hourMs;
      if (hourStart + 59 * minuteMs < startMinute) continue;
      for (const minute of cron.minutesAsc) {
        const slot = hourStart + minute * minuteMs;
        if (slot < startMinute) continue;
        results.push(formatBeijingSlot(slot));
        if (results.length >= count) break;
      }
      if (results.length >= count) break;
    }
  }
  return results;
}

export function formatBeijingTime(ms = Date.now()) {
  if (!Number.isFinite(ms)) return '';
  return `${new Date(ms + beijingOffset).toISOString().slice(0, 19)}+08:00`;
}
