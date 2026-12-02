// Overlay Events tab (v1.68.0): the phase rule the tab and the "starting"
// banner share. The table is copied into the ASOP Overlay's tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  DESKTOP_SCOPES,
  desktopEventDays,
  eventAlertDue,
  eventAlertVersion,
  eventPhase,
  keepOnOverlay,
  sortOverlayEvents,
} from '../dist/index.js';

const table = JSON.parse(readFileSync(new URL('./fixtures/eventPhases.json', import.meta.url), 'utf8'));

for (const c of table.cases) {
  test(`phase table: ${c.name}`, () => {
    const now = new Date(c.now);
    assert.equal(eventPhase(c.event, now), c.phase, 'phase');
    assert.equal(eventAlertDue(c.event, now), c.alertDue, 'banner');
    assert.equal(keepOnOverlay(c.event, now, true), c.keepSignedUp, 'kept for someone signed up');
    assert.equal(keepOnOverlay(c.event, now, false), c.keepOthers, 'kept for others');
  });
}

test('the banner is only ever due when the tab says soon or live', () => {
  for (const c of table.cases) {
    if (eventAlertDue(c.event, new Date(c.now))) assert.ok(['soon', 'live'].includes(c.phase), c.name);
  }
});

test('phases are instants: the same moment in any time zone gives the same phase', () => {
  const e = { startTime: '2026-11-01T07:00:00.000Z', status: 'ACTIVE' }; // the moment Chicago's clocks go back (2 AM CDT = 1 AM CST)
  assert.equal(eventPhase(e, new Date('2026-11-01T01:50:00-05:00')), 'soon'); // CDT
  assert.equal(eventPhase(e, new Date('2026-11-01T00:50:00-06:00')), 'soon'); // the same moment in CST
  assert.equal(eventPhase(e, new Date('2026-11-01T07:50:00+00:00')), 'live');
});

test('a reschedule under 2 minutes keeps the start version; a real one changes it', () => {
  const a = new Date('2026-12-05T20:00:00Z');
  assert.equal(eventAlertVersion(new Date(a.getTime() + 60_000)), eventAlertVersion(a));
  assert.notEqual(eventAlertVersion(new Date(a.getTime() + 30 * 60_000)), eventAlertVersion(a));
});

test('days are clamped and the events scopes exist', () => {
  assert.equal(desktopEventDays(undefined), 7);
  assert.equal(desktopEventDays('3'), 3);
  assert.equal(desktopEventDays('0'), 1);
  assert.equal(desktopEventDays('99'), 14);
  assert.equal(desktopEventDays('-2'), 7);
  assert.equal(desktopEventDays(['3']), 7);
  assert.ok(DESKTOP_SCOPES.includes('events:read') && DESKTOP_SCOPES.includes('events:write'));
});

test('sign-ups first, then by start; the list is cut and says how many more', () => {
  const ev = (id, start, status = 'none', waitlistRole = null) => ({
    id,
    startTime: start,
    mine: { status, waitlistRole },
  });
  const { events, more } = sortOverlayEvents(
    [
      ev('a', '2026-12-05T20:00:00Z'),
      ev('b', '2026-12-06T20:00:00Z', 'yes'),
      ev('c', '2026-12-04T20:00:00Z'),
      ev('d', '2026-12-07T20:00:00Z', 'none', 'pilot'),
      ev('e', '2026-12-03T20:00:00Z', 'maybe'),
    ],
    4,
  );
  assert.deepEqual(
    events.map((e) => e.id),
    ['e', 'b', 'd', 'c'],
  );
  assert.equal(more, 1);
});
