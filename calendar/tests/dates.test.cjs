const test = require('node:test');
const assert = require('node:assert/strict');
const { parseDateTime, parseLocalDate, validateTiming, validateRange, validateTimeZone } = require('../build/dates.js');
const { toolSchemas } = require('../build/schemas.js');

test('timed inputs preserve the instant expressed by the supplied offset', () => {
  assert.equal(parseDateTime('2026-12-15T14:30:00+09:00'), Date.parse('2026-12-15T05:30:00Z'));
  assert.equal(parseDateTime('2026-12-15T00:30:00+09:00'), Date.parse('2026-12-14T15:30:00Z'));
  assert.equal(parseDateTime('2026-12-15T14:30:00.123+09:00'), Date.parse('2026-12-15T05:30:00.123Z'));
});

test('ISO validation is independent of the Node process timezone', () => {
  const original = process.env.TZ;
  try {
    for (const zone of ['Asia/Tokyo', 'America/Los_Angeles', 'UTC']) {
      process.env.TZ = zone;
      assert.equal(parseDateTime('2026-12-15T14:30:00+09:00'), 1797312600000);
      assert.equal(parseLocalDate('2026-12-15'), '2026-12-15');
    }
  } finally {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  }
});

test('date validation rejects normalized impossible dates and accepts leap days', () => {
  for (const value of ['2026-02-30', '2026-02-29', '2026-04-31', '0000-01-01', '2026-13-01']) {
    assert.throws(() => parseLocalDate(value), { code: 'INVALID_DATE' });
    assert.throws(() => parseDateTime(`${value}T12:00:00+09:00`), { code: 'INVALID_DATE_TIME' });
  }
  assert.equal(parseLocalDate('2028-02-29'), '2028-02-29');
  assert.equal(parseDateTime('2028-02-29T12:00:00Z'), Date.parse('2028-02-29T12:00:00Z'));
});

test('natural language, timezone-less datetimes, and invalid offsets never become midnight', () => {
  for (const value of [
    '15 December 2026 at 2:30 PM', '2026年12月15日 14:30',
    '2026-12-15', '2026-12-15 14:30', '2026-12-15T14:30:00',
    '2026-12-15T24:00:00Z', '2026-12-15T12:60:00Z', '2026-12-15T12:00:60Z',
    '2026-12-15T12:00:00+14:01', '2026-12-15T12:00:00-00:00',
  ]) assert.throws(() => parseDateTime(value), { code: 'INVALID_DATE_TIME' });
});

test('different DST offsets are evaluated as instants, not naive clock times', () => {
  const start = '2026-03-08T01:30:00-05:00';
  const end = '2026-03-08T03:30:00-04:00';
  assert.equal(parseDateTime(end) - parseDateTime(start), 60 * 60 * 1000);
  assert.doesNotThrow(() => validateTiming({ start_date: start, end_date: end, all_day: false, time_zone: 'America/New_York' }));
});

test('all-day input uses dates plus an explicit zone and an exclusive end', () => {
  const timing = { start_date: '2026-12-15', end_date: '2026-12-16', all_day: true, time_zone: 'Asia/Tokyo' };
  assert.doesNotThrow(() => validateTiming(timing));
  assert.throws(() => validateTiming({ ...timing, end_date: '2026-12-15' }), { code: 'INVALID_RANGE' });
  assert.throws(() => validateTiming({ ...timing, time_zone: undefined }), { code: 'INVALID_TIME_ZONE' });
  assert.throws(() => validateTiming({ ...timing, start_date: '2026-12-15T00:00:00+09:00' }), { code: 'INVALID_DATE' });
  assert.throws(() => validateTimeZone('Not/A_Real_Zone'), { code: 'INVALID_TIME_ZONE' });
});

test('ranges are positive, bounded, and compare actual instants', () => {
  assert.doesNotThrow(() => validateRange('2026-01-01T00:00:00Z', '2027-01-02T00:00:00Z'));
  for (const end of ['2026-01-01T00:00:00Z', '2025-12-31T23:59:59Z', '2027-01-03T00:00:00Z']) {
    assert.throws(() => validateRange('2026-01-01T00:00:00Z', end), { code: 'INVALID_RANGE' });
  }
});

test('create schema refuses reversed times and undocumented title/name targeting', () => {
  const input = { calendar_id: 'cal-work', summary: '予定', all_day: false, start_date: '2026-12-15T14:30:00+09:00', end_date: '2026-12-15T15:00:00+09:00' };
  assert.equal(toolSchemas.create_event.parse(input).start_date, input.start_date);
  assert.throws(() => toolSchemas.create_event.parse({ ...input, end_date: input.start_date }));
  assert.throws(() => toolSchemas.create_event.parse({ ...input, calendar: '仕事' }));
  assert.throws(() => toolSchemas.create_event.parse({ ...input, recurrence: 'weekly' }));
});

test('updates require all temporal fields together and permit clearing text', () => {
  const identity = { calendar_id: 'cal-work', event_id: 'event-1' };
  assert.throws(() => toolSchemas.update_event.parse({ ...identity, start_date: '2026-12-15T14:30:00+09:00' }));
  assert.throws(() => toolSchemas.update_event.parse({ ...identity, all_day: true }));
  assert.throws(() => toolSchemas.update_event.parse(identity));
  assert.equal(toolSchemas.update_event.parse({ ...identity, location: '', description: '' }).description, '');
  assert.throws(() => toolSchemas.update_event.parse({ summary: '定例', new_summary: '変更' }));
});

test('alarm edits distinguish omitted, cleared, and bounded whole-minute lists', () => {
  const identity = { calendar_id: 'cal-work', event_id: 'event-1' };
  assert.deepEqual(toolSchemas.update_event.parse({ ...identity, alert_minutes: [] }).alert_minutes, []);
  assert.equal(toolSchemas.update_event.parse({ ...identity, location: '' }).alert_minutes, undefined);
  for (const value of [-1, 1.5, 525601, Array.from({ length: 21 }, () => 5)]) {
    assert.throws(() => toolSchemas.update_event.parse({ ...identity, alert_minutes: value }));
  }
});
