import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDatabase } from '../../src/db/schema.js';
import { ZoneRepository } from '../../src/db/repositories/zone-repository.js';
import { SensorRepository } from '../../src/db/repositories/sensor-repository.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventRepository, KEYPAD_REJECTION_WINDOW_MS } from '../../src/events/event-repository.js';

describe('EventRepository', () => {
  afterEach(() => {
    vi.useRealTimers();
  });


  it('records an event with defaults for optional reference fields', () => {
    const repo = new EventRepository(createDatabase(':memory:'));

    const event = repo.record({ type: 'armed', source: 'user' });

    expect(event.id).toBeTruthy();
    expect(event.type).toBe('armed');
    expect(event.source).toBe('user');
    expect(event.sourceUserId).toBeNull();
    expect(event.relatedZoneId).toBeNull();
    expect(event.relatedSensorId).toBeNull();
    expect(event.details).toBeNull();
    expect(typeof event.occurredAt).toBe('number');
  });

  it('records an event with all optional fields set', () => {
    const db = createDatabase(':memory:');
    const zone = new ZoneRepository(db).create('Front Door');
    const sensor = new SensorRepository(db).create({
      zwaveNodeId: 5,
      zoneId: zone.id,
      name: 'Door Sensor',
      category: 'intrusion',
    });
    const repo = new EventRepository(db);

    const event = repo.record({
      type: 'breach',
      source: 'system',
      relatedZoneId: zone.id,
      relatedSensorId: sensor.id,
      details: 'Sensor breached while armed_away',
    });

    expect(event.relatedZoneId).toBe(zone.id);
    expect(event.relatedSensorId).toBe(sensor.id);
    expect(event.details).toBe('Sensor breached while armed_away');
  });

  it('rejects an unknown event type', () => {
    const repo = new EventRepository(createDatabase(':memory:'));

    expect(() =>
      repo.record({ type: 'not_a_real_type' as unknown as 'armed', source: 'user' }),
    ).toThrow(/unknown security event type/);
  });

  it('list returns events newest-first', () => {
    const repo = new EventRepository(createDatabase(':memory:'));
    const first = repo.record({ type: 'armed', source: 'user' });
    const second = repo.record({ type: 'disarmed', source: 'user' });
    const third = repo.record({ type: 'breach', source: 'system' });

    const result = repo.list();

    expect(result.map((e) => e.id)).toEqual([third.id, second.id, first.id]);
  });

  it('list filters to events at or after `since`', () => {
    const repo = new EventRepository(createDatabase(':memory:'));
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    repo.record({ type: 'armed', source: 'user' });
    vi.setSystemTime(2_000);
    const after = repo.record({ type: 'disarmed', source: 'user' });

    const result = repo.list({ since: 2_000 });

    expect(result.map((e) => e.id)).toEqual([after.id]);
  });

  it('list caps results at `limit`', () => {
    const repo = new EventRepository(createDatabase(':memory:'));
    repo.record({ type: 'armed', source: 'user' });
    repo.record({ type: 'disarmed', source: 'user' });
    const last = repo.record({ type: 'breach', source: 'system' });

    const result = repo.list({ limit: 1 });

    expect(result.map((e) => e.id)).toEqual([last.id]);
  });
});

describe('EventRepository.recordKeypadCodeRejected', () => {
  const T0 = 1_700_000_000_000;
  const WINDOW = KEYPAD_REJECTION_WINDOW_MS;

  it('opens an event for the first rejected code, naming the keypad and carrying no user or reason', () => {
    const repo = new EventRepository(createDatabase(':memory:'));

    const { event, opened } = repo.recordKeypadCodeRejected(12, { deviceName: 'Ring Keypad', now: T0 });

    expect(opened).toBe(true);
    expect(event).toMatchObject({
      type: 'keypad_code_rejected',
      source: 'system',
      sourceUserId: null,
      actor: 'System',
      deviceId: 'node-12',
      deviceName: 'Ring Keypad',
      keypadNodeId: 12,
      attemptCount: 1,
      occurredAt: T0,
      lastAttemptAt: T0,
      details: 'Code rejected at keypad',
    });
    expect(repo.findById(event.id)).toEqual(event);
  });

  it('folds attempts inside the window into the one event, keeping its start and moving the last attempt', () => {
    const repo = new EventRepository(createDatabase(':memory:'));
    const first = repo.recordKeypadCodeRejected(12, { now: T0 }).event;

    const second = repo.recordKeypadCodeRejected(12, { now: T0 + 5_000 });
    const third = repo.recordKeypadCodeRejected(12, { now: T0 + WINDOW - 1 });

    expect(second.opened).toBe(false);
    expect(third.opened).toBe(false);
    const events = repo.list({ types: ['keypad_code_rejected'] });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      id: first.id,
      attemptCount: 3,
      occurredAt: T0,
      lastAttemptAt: T0 + WINDOW - 1,
      details: 'Code rejected at keypad (3 attempts)',
    });
  });

  it('opens a new event for the first attempt after the window, even when the last one was recent', () => {
    const repo = new EventRepository(createDatabase(':memory:'));
    const first = repo.recordKeypadCodeRejected(12, { now: T0 }).event;
    repo.recordKeypadCodeRejected(12, { now: T0 + WINDOW - 1 });

    const next = repo.recordKeypadCodeRejected(12, { now: T0 + WINDOW });

    expect(next.opened).toBe(true);
    expect(next.event.id).not.toBe(first.id);
    expect(next.event).toMatchObject({ attemptCount: 1, occurredAt: T0 + WINDOW });
    const events = repo.list({ types: ['keypad_code_rejected'] });
    expect(events.map((e) => e.attemptCount)).toEqual([1, 2]);
  });

  it('does not fold an attempt into an event from the future when the clock has stepped back', () => {
    const repo = new EventRepository(createDatabase(':memory:'));
    const recorded = vi.fn();
    repo.on('event_recorded', recorded);
    const future = repo.recordKeypadCodeRejected(12, { now: T0 + 10 * WINDOW }).event;

    const back = repo.recordKeypadCodeRejected(12, { now: T0 });
    const again = repo.recordKeypadCodeRejected(12, { now: T0 + 1 });

    expect(back.opened).toBe(true);
    expect(back.event.id).not.toBe(future.id);
    expect(again).toMatchObject({ opened: false, event: { id: back.event.id, attemptCount: 2 } });
    expect(repo.findById(future.id)?.attemptCount).toBe(1);
    expect(recorded).toHaveBeenCalledTimes(2);
  });

  it('keeps separate keypads in separate events', () => {
    const repo = new EventRepository(createDatabase(':memory:'));

    repo.recordKeypadCodeRejected(12, { now: T0 });
    repo.recordKeypadCodeRejected(13, { now: T0 + 1 });
    repo.recordKeypadCodeRejected(12, { now: T0 + 2 });

    const byNode = new Map(repo.list({ types: ['keypad_code_rejected'] }).map((e) => [e.keypadNodeId, e.attemptCount]));
    expect(byNode).toEqual(new Map([[12, 2], [13, 1]]));
    expect(repo.list({ deviceId: 'node-13' })).toHaveLength(1);
  });

  it('counts an attempt after a clock rollback without moving the last attempt backward', () => {
    const repo = new EventRepository(createDatabase(':memory:'));
    const first = repo.recordKeypadCodeRejected(12, { now: T0 }).event;
    repo.recordKeypadCodeRejected(12, { now: T0 + 5_000 });

    const result = repo.recordKeypadCodeRejected(12, { now: T0 + 1_000 });

    expect(result).toMatchObject({
      opened: false,
      event: { id: first.id, attemptCount: 3, occurredAt: T0, lastAttemptAt: T0 + 5_000 },
    });
    expect(repo.findById(first.id)).toEqual(result.event);
  });

  it('emits event_recorded only when a window opens', () => {
    const repo = new EventRepository(createDatabase(':memory:'));
    const recorded = vi.fn();
    repo.on('event_recorded', recorded);

    repo.recordKeypadCodeRejected(12, { now: T0 });
    repo.recordKeypadCodeRejected(12, { now: T0 + 1 });
    repo.recordKeypadCodeRejected(12, { now: T0 + WINDOW });

    expect(recorded).toHaveBeenCalledTimes(2);
  });

  it('leaves other events without keypad fields', () => {
    const repo = new EventRepository(createDatabase(':memory:'));

    expect(repo.record({ type: 'armed', source: 'user' })).toMatchObject({ keypadNodeId: null, attemptCount: null, lastAttemptAt: null });
  });

  it('does not lose a count when two connections to the same database record at once', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rejected-codes-'));
    const path = join(dir, 'alarm.db');
    const dbA = createDatabase(path);
    const dbB = createDatabase(path);
    try {
      const a = new EventRepository(dbA);
      const b = new EventRepository(dbB);
      for (let i = 0; i < 10; i++) {
        (i % 2 === 0 ? a : b).recordKeypadCodeRejected(12, { now: T0 + i });
      }
      const events = a.list({ types: ['keypad_code_rejected'] });
      expect(events).toHaveLength(1);
      expect(events[0]!.attemptCount).toBe(10);
    } finally {
      dbA.close();
      dbB.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('can be filtered by the new event type', () => {
    const repo = new EventRepository(createDatabase(':memory:'));
    repo.record({ type: 'armed', source: 'user' });
    repo.recordKeypadCodeRejected(12, { now: T0 });

    expect(repo.list({ types: ['keypad_code_rejected'] }).map((e) => e.type)).toEqual(['keypad_code_rejected']);
  });
});
