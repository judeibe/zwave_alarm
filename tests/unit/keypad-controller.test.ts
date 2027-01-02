import { GuestScheduleRepository, type Weekday } from '../../src/auth/guest-schedule.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CommandClasses } from '@zwave-js/core';
import { createDatabase } from '../../src/db/schema.js';
import { AlarmPanelRepository } from '../../src/alarm/panel-repository.js';
import { EventRepository, KEYPAD_REJECTION_WINDOW_MS } from '../../src/events/event-repository.js';
import { ZoneRepository } from '../../src/db/repositories/zone-repository.js';
import { ModeConfigRepository } from '../../src/db/repositories/mode-config-repository.js';
import { PanelService } from '../../src/alarm/panel-service.js';
import { UserRepository } from '../../src/auth/user-repository.js';
import { LockoutPolicyRepository } from '../../src/auth/lockout-policy-repository.js';
import { LockoutService } from '../../src/auth/lockout-service.js';
import { KeypadService } from '../../src/keypads/keypad-service.js';
import { KeypadController } from '../../src/keypads/keypad-controller.js';
import { ringKeypadV2Adapter } from '../../src/keypads/adapters/ring-keypad-v2.adapter.js';

const NODE = 12;
const DELAY_MS = 30;

const INDICATOR = CommandClasses.Indicator;
const indicatorWrite = (property: number, propertyKey: number, value: number) => ({
  commandClass: INDICATOR,
  endpoint: 0,
  property,
  propertyKey,
  value,
});

const entryControl = (eventType: number, eventData?: string) => ({
  commandClass: CommandClasses['Entry Control'],
  args: { eventType, eventData },
});

function build(options: { requireCodeToArm?: boolean; exitDelayMs?: number } = {}) {
  const setting = { requireCodeToArm: options.requireCodeToArm ?? false };
  /** Moves the controller's clock forward without touching real timers. */
  const clock = { offsetMs: 0 };
  const db = createDatabase(':memory:');
  const eventRepo = new EventRepository(db);
  const zoneRepo = new ZoneRepository(db);
  const userRepo = new UserRepository(db);
  const panelService = new PanelService(new AlarmPanelRepository(db), eventRepo, {
    modeConfig: new ModeConfigRepository(db),
    exitDelayMs: options.exitDelayMs ?? DELAY_MS,
    entryDelayMs: DELAY_MS,
  });
  const lockoutService = new LockoutService(userRepo, new LockoutPolicyRepository(db), eventRepo, panelService);

  /** Writes that reached a keypad, in the order they completed. */
  const writes: Array<{ nodeId: number; writes: unknown[] }> = [];
  /** Every write attempt, including ones still held or rejected, in the order they were started. */
  const attempts: Array<{ nodeId: number; writes: unknown[] }> = [];
  /**
   * `failNext`: how many upcoming writes are rejected. `holdNext`: the next write waits on this promise instead.
   * `onlyNode` limits both to one keypad (null: whichever keypad is written to next).
   */
  const control: { failNext: number; holdNext: Promise<void> | null; onlyNode: number | null } = {
    failNext: 0,
    holdNext: null,
    onlyNode: null,
  };
  const keypads = new KeypadService((nodeId, w) => {
    attempts.push({ nodeId, writes: w });
    const targeted = control.onlyNode === null || control.onlyNode === nodeId;
    if (targeted && control.holdNext) {
      const held = control.holdNext;
      control.holdNext = null;
      return held.then(() => {
        writes.push({ nodeId, writes: w });
      });
    }
    if (targeted && control.failNext > 0) {
      control.failNext -= 1;
      return Promise.reject(new Error('node asleep'));
    }
    writes.push({ nodeId, writes: w });
    return Promise.resolve();
  });
  keypads.add(NODE, ringKeypadV2Adapter);
  const schedules = new GuestScheduleRepository(db);
  new KeypadController(keypads, panelService, userRepo, lockoutService, eventRepo, zoneRepo, {
    requireCodeToArm: () => setting.requireCodeToArm,
    guestSchedules: schedules,
    now: () => clock.offsetMs + Date.now(),
  }).start();
  writes.length = 0; // drop the sync-on-add indication; tests look at what happens afterwards

  const wrote = (...expected: unknown[]) => writes.some((entry) => JSON.stringify(entry.writes) === JSON.stringify(expected));
  return { panelService, keypads, userRepo, zoneRepo, eventRepo, writes, attempts, wrote, setting, schedules, clock, db, control };
}

/** `arm()` resolves once the exit delay has started, so wait for the armed mode to actually be committed. */
async function armPanel(panelService: PanelService, mode: 'armed_away' | 'armed_home'): Promise<void> {
  await panelService.arm(mode, { source: 'native' });
  await vi.waitFor(() => expect(panelService.getState().mode).toBe(mode));
}

describe('KeypadController', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('arming with no exit delay', () => {
    const EXIT_DELAY_INDICATOR = 18;
    const ARMED_HOME_INDICATOR = 10;
    const indicatorsWritten = (writes: Array<{ writes: unknown[] }>) =>
      writes.flatMap((entry) => entry.writes as Array<{ property: number }>).map((write) => write.property);

    it('shows the armed mode and never an exit-delay indication', async () => {
      const { panelService, keypads, userRepo, writes } = build({ exitDelayMs: 0 });
      userRepo.create({ name: 'Ada', role: 'administrator', code: '1234' });

      keypads.receive(NODE, entryControl(6)); // Arm Home
      await vi.waitFor(() => expect(panelService.getState().mode).toBe('armed_home'));
      await vi.waitFor(() => expect(indicatorsWritten(writes)).toContain(ARMED_HOME_INDICATOR));

      expect(indicatorsWritten(writes)).not.toContain(EXIT_DELAY_INDICATOR);
    });

    it('still shows the exit delay when one is configured', async () => {
      const { panelService, keypads, writes } = build();

      keypads.receive(NODE, entryControl(6));
      await vi.waitFor(() => expect(panelService.getState().mode).toBe('armed_home'));

      expect(indicatorsWritten(writes)).toContain(EXIT_DELAY_INDICATOR);
    });
  });

  describe('disarming', () => {
    it('disarms with a valid code', async () => {
      const { panelService, keypads, userRepo } = build();
      userRepo.create({ name: 'Ada', role: 'administrator', code: '1234' });
      await armPanel(panelService, 'armed_away');

      keypads.receive(NODE, entryControl(2, '1234'));

      await vi.waitFor(() => expect(panelService.getState().mode).toBe('disarmed'));
    });

    it('disarms from the Disarm button when a code was typed first', async () => {
      const { panelService, keypads, userRepo } = build();
      userRepo.create({ name: 'Ada', role: 'administrator', code: '1234' });
      await armPanel(panelService, 'armed_home');

      keypads.receive(NODE, entryControl(3, '1234'));

      await vi.waitFor(() => expect(panelService.getState().mode).toBe('disarmed'));
    });

    it('keeps the panel armed and plays the rejected tone for a wrong code', async () => {
      const { panelService, keypads, userRepo, wrote } = build();
      userRepo.create({ name: 'Ada', role: 'administrator', code: '1234' });
      await armPanel(panelService, 'armed_away');

      keypads.receive(NODE, entryControl(2, '9999'));

      await vi.waitFor(() => expect(wrote(indicatorWrite(9, 1, 1))).toBe(true));
      expect(panelService.getState().mode).toBe('armed_away');
    });

    it('rejects the Disarm button when no code was typed', async () => {
      const { panelService, keypads, userRepo, wrote } = build();
      userRepo.create({ name: 'Ada', role: 'administrator', code: '1234' });
      await armPanel(panelService, 'armed_away');

      keypads.receive(NODE, entryControl(3));

      await vi.waitFor(() => expect(wrote(indicatorWrite(9, 1, 1))).toBe(true));
      expect(panelService.getState().mode).toBe('armed_away');
    });

    it('does nothing when a code is entered while already disarmed', async () => {
      const { panelService, keypads, userRepo, writes } = build();
      userRepo.create({ name: 'Ada', role: 'administrator', code: '1234' });

      keypads.receive(NODE, entryControl(2, '9999'));
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(panelService.getState().mode).toBe('disarmed');
      expect(writes).toEqual([]);
    });

    it('refuses a locked account and an expired guest code like a wrong code', async () => {
      const { panelService, keypads, userRepo } = build();
      const locked = userRepo.create({ name: 'Locked', role: 'member', code: '1111' });
      userRepo.lock(locked.id, 300);
      userRepo.create({ name: 'Old guest', role: 'guest', code: '2222', guestExpiresAt: Date.now() - 1000 });
      await armPanel(panelService, 'armed_away');

      keypads.receive(NODE, entryControl(2, '1111'));
      keypads.receive(NODE, entryControl(2, '2222'));
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(panelService.getState().mode).toBe('armed_away');
    });

    it('refuses a guest outside their schedule and tells the owner, but lets them in inside it', async () => {
      const { panelService, keypads, userRepo, eventRepo, schedules } = build();
      const guest = userRepo.create({ name: 'Sitter', role: 'guest', code: '3333', guestExpiresAt: Date.now() + 1e9 });
      const today = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][new Date().getDay()] as Weekday;
      const otherDay = (['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as Weekday[]).find((day) => day !== today)!;
      const schedule = schedules.create(guest.id, { name: 'Other day', days: [otherDay], allDay: true, start: null, end: null, timeZone: null });
      await armPanel(panelService, 'armed_away');

      keypads.receive(NODE, entryControl(2, '3333'));
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(panelService.getState().mode).toBe('armed_away');
      expect(
        eventRepo.list().some((event) => event.type === 'guest_code_used' && event.details?.includes('outside their schedule')),
      ).toBe(true);

      schedules.update({ ...schedule, days: [today] });
      keypads.receive(NODE, entryControl(2, '3333'));
      await vi.waitFor(() => expect(panelService.getState().mode).toBe('disarmed'));
    });

    it('lets a zone-restricted guest disarm only their zone, and records the guest code use', async () => {
      const { panelService, keypads, userRepo, zoneRepo, eventRepo } = build();
      const zone = zoneRepo.create('Garage');
      const guest = userRepo.create({
        name: 'Gus',
        role: 'guest',
        code: '4321',
        guestExpiresAt: Date.now() + 100_000,
        guestZoneId: zone.id,
      });
      await armPanel(panelService, 'armed_away');

      keypads.receive(NODE, entryControl(2, '4321'));

      await vi.waitFor(() => expect(panelService.getState().disarmedZoneIds).toEqual([zone.id]));
      expect(panelService.getState().mode).toBe('armed_away');
      expect(eventRepo.list().some((event) => event.type === 'guest_code_used' && event.sourceUserId === guest.id)).toBe(true);
    });
  });

  describe('rejected codes as security events', () => {
    const SENTINEL = '90817263';
    const rejectedEvents = (eventRepo: EventRepository) => eventRepo.list({ types: ['keypad_code_rejected'] });
    /** Lets the controller's async handling of the queued inputs finish. */
    const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

    function streamOf(keypads: KeypadService) {
      const seen: unknown[] = [];
      keypads.on('keypad_event', (event: unknown) => seen.push(event));
      return seen;
    }

    it('records an unknown code', async () => {
      const { panelService, keypads, userRepo, eventRepo } = build();
      userRepo.create({ name: 'Ada', role: 'administrator', code: '1234' });
      await armPanel(panelService, 'armed_away');

      keypads.receive(NODE, entryControl(2, '9999'));

      await vi.waitFor(() => expect(rejectedEvents(eventRepo)).toHaveLength(1));
      expect(rejectedEvents(eventRepo)[0]).toMatchObject({ keypadNodeId: NODE, attemptCount: 1, deviceId: `node-${String(NODE)}` });
    });

    it('records a code for a locked account', async () => {
      const { panelService, keypads, userRepo, eventRepo } = build();
      const locked = userRepo.create({ name: 'Locked', role: 'member', code: '1111' });
      userRepo.lock(locked.id, 300);
      await armPanel(panelService, 'armed_away');

      keypads.receive(NODE, entryControl(2, '1111'));

      await vi.waitFor(() => expect(rejectedEvents(eventRepo)).toHaveLength(1));
      expect(panelService.getState().mode).toBe('armed_away');
    });

    it('records an expired guest code', async () => {
      const { panelService, keypads, userRepo, eventRepo } = build();
      userRepo.create({ name: 'Old guest', role: 'guest', code: '2222', guestExpiresAt: Date.now() - 1000 });
      await armPanel(panelService, 'armed_away');

      keypads.receive(NODE, entryControl(2, '2222'));

      await vi.waitFor(() => expect(rejectedEvents(eventRepo)).toHaveLength(1));
      expect(panelService.getState().mode).toBe('armed_away');
    });

    it('records a wrong code used to arm when a code is needed to arm', async () => {
      const { keypads, userRepo, eventRepo } = build({ requireCodeToArm: true });
      userRepo.create({ name: 'Ada', role: 'administrator', code: '1234' });

      keypads.receive(NODE, entryControl(5, '9999'));

      await vi.waitFor(() => expect(rejectedEvents(eventRepo)).toHaveLength(1));
    });

    it('records a wrong code used with Disarm while already disarmed', async () => {
      const { keypads, userRepo, eventRepo } = build();
      userRepo.create({ name: 'Ada', role: 'administrator', code: '1234' });

      keypads.receive(NODE, entryControl(3, '9999'));

      await vi.waitFor(() => expect(rejectedEvents(eventRepo)).toHaveLength(1));
    });

    it('does not record a refusal when no code was typed, or a valid code, or a wrong code while disarmed', async () => {
      const { panelService, keypads, userRepo, eventRepo } = build({ requireCodeToArm: true });
      userRepo.create({ name: 'Ada', role: 'administrator', code: '1234' });

      keypads.receive(NODE, entryControl(5)); // Arm Away with no code: refused, but nothing was guessed
      keypads.receive(NODE, entryControl(2, '9999')); // disarmed, so a typed code does nothing
      await settle();
      keypads.receive(NODE, entryControl(5, '1234'));
      await vi.waitFor(() => expect(panelService.getState().mode).toBe('armed_away'));
      keypads.receive(NODE, entryControl(3, '1234'));
      await vi.waitFor(() => expect(panelService.getState().mode).toBe('disarmed'));

      expect(rejectedEvents(eventRepo)).toEqual([]);
    });

    it('collapses a burst of wrong codes into one event with the count, and a later one after the window gets a new event', async () => {
      const { panelService, keypads, userRepo, eventRepo, clock } = build();
      userRepo.create({ name: 'Ada', role: 'administrator', code: '1234' });
      await armPanel(panelService, 'armed_away');

      for (const code of ['1', '2', '3', '4']) {
        keypads.receive(NODE, entryControl(2, code));
      }
      await vi.waitFor(() => expect(rejectedEvents(eventRepo)[0]?.attemptCount).toBe(4));
      expect(rejectedEvents(eventRepo)).toHaveLength(1);

      clock.offsetMs = KEYPAD_REJECTION_WINDOW_MS + 1_000;
      keypads.receive(NODE, entryControl(2, '5'));
      await vi.waitFor(() => expect(rejectedEvents(eventRepo)).toHaveLength(2));
      expect(rejectedEvents(eventRepo).map((event) => event.attemptCount)).toEqual([1, 4]);
    });

    it('gives separate keypads separate events', async () => {
      const { panelService, keypads, userRepo, eventRepo } = build();
      keypads.add(13, ringKeypadV2Adapter);
      userRepo.create({ name: 'Ada', role: 'administrator', code: '1234' });
      await armPanel(panelService, 'armed_away');

      keypads.receive(NODE, entryControl(2, '1'));
      keypads.receive(13, entryControl(2, '2'));
      keypads.receive(13, entryControl(2, '3'));

      await vi.waitFor(() => expect(rejectedEvents(eventRepo).map((e) => e.attemptCount).sort()).toEqual([1, 2]));
      expect(rejectedEvents(eventRepo).map((e) => e.keypadNodeId).sort()).toEqual([NODE, 13].sort());
    });

    it('publishes keypad.event code_rejected with the running attempt count, after the code_entered event', async () => {
      const { panelService, keypads, userRepo } = build();
      userRepo.create({ name: 'Ada', role: 'administrator', code: '1234' });
      await armPanel(panelService, 'armed_away');
      const seen = streamOf(keypads);

      keypads.receive(NODE, entryControl(2, '1'));
      keypads.receive(NODE, entryControl(2, '2'));

      await vi.waitFor(() => expect(seen).toHaveLength(4));
      expect(seen).toEqual([
        { nodeId: NODE, adapterId: 'ring-keypad-v2', input: { kind: 'code_entered' } },
        { nodeId: NODE, adapterId: 'ring-keypad-v2', input: { kind: 'code_rejected', attempts: 1 } },
        { nodeId: NODE, adapterId: 'ring-keypad-v2', input: { kind: 'code_entered' } },
        { nodeId: NODE, adapterId: 'ring-keypad-v2', input: { kind: 'code_rejected', attempts: 2 } },
      ]);
    });

    it('does not publish code_rejected for a code that works', async () => {
      const { panelService, keypads, userRepo } = build();
      userRepo.create({ name: 'Ada', role: 'administrator', code: '1234' });
      await armPanel(panelService, 'armed_away');
      const seen = streamOf(keypads);

      keypads.receive(NODE, entryControl(2, '1234'));
      await vi.waitFor(() => expect(panelService.getState().mode).toBe('disarmed'));

      expect(seen).toEqual([{ nodeId: NODE, adapterId: 'ring-keypad-v2', input: { kind: 'code_entered' } }]);
    });

    it('still plays the rejected tone when recording fails', async () => {
      const { panelService, keypads, userRepo, eventRepo, wrote } = build();
      userRepo.create({ name: 'Ada', role: 'administrator', code: '1234' });
      await armPanel(panelService, 'armed_away');
      vi.spyOn(eventRepo, 'recordKeypadCodeRejected').mockImplementation(() => {
        throw new Error('database is locked');
      });
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const seen = streamOf(keypads);

      keypads.receive(NODE, entryControl(2, '9999'));

      await vi.waitFor(() => expect(wrote(indicatorWrite(9, 1, 1))).toBe(true));
      expect(seen).toEqual([{ nodeId: NODE, adapterId: 'ring-keypad-v2', input: { kind: 'code_entered' } }]);
      vi.restoreAllMocks();
    });

    it('never stores, logs or publishes the entered code', async () => {
      vi.stubEnv('LOG_LEVEL', 'debug');
      const logged: string[] = [];
      for (const method of ['log', 'error', 'warn', 'info', 'debug'] as const) {
        vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(' ')));
      }
      const { panelService, keypads, userRepo, eventRepo, writes, db } = build({ requireCodeToArm: true });
      // The sentinel is the real code of a locked account and of an expired guest, and also a code nobody has.
      const locked = userRepo.create({ name: 'Locked', role: 'member', code: SENTINEL });
      userRepo.lock(locked.id, 300);
      userRepo.create({ name: 'Old guest', role: 'guest', code: `${SENTINEL}1`, guestExpiresAt: Date.now() - 1000 });
      await armPanel(panelService, 'armed_away');
      const keypadStream = streamOf(keypads);
      const recorded: unknown[] = [];
      eventRepo.on('event_recorded', (event: unknown) => recorded.push(event));

      keypads.receive(NODE, entryControl(2, SENTINEL)); // locked account
      keypads.receive(NODE, entryControl(2, `${SENTINEL}1`)); // expired guest
      keypads.receive(NODE, entryControl(2, `${SENTINEL}2`)); // unknown
      keypads.receive(NODE, entryControl(5, `${SENTINEL}3`)); // unknown, used to arm
      await vi.waitFor(() => expect(rejectedEvents(eventRepo)[0]?.attemptCount).toBe(4));
      await settle();

      const everything = {
        // Every row and every table, as stored: user codes are only kept as hashes.
        database: db.serialize().toString('latin1'),
        events: eventRepo.list(),
        logs: logged,
        stream: keypadStream,
        recorded,
        writes,
      };
      for (const [where, value] of Object.entries(everything)) {
        const text = typeof value === 'string' ? value : JSON.stringify(value);
        expect(text.length, where).toBeGreaterThan(0);
        expect(text, where).not.toContain(SENTINEL);
      }
      expect(logged.some((line) => line.includes('keypad request rejected'))).toBe(true);
      expect(keypadStream).toContainEqual({ nodeId: NODE, adapterId: 'ring-keypad-v2', input: { kind: 'code_rejected', attempts: 4 } });
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    });
  });

  describe('arming', () => {
    it('arms away from the Arm Away button without a code by default', async () => {
      const { panelService, keypads } = build();

      keypads.receive(NODE, entryControl(5));

      await vi.waitFor(() => expect(panelService.getState().mode).toBe('armed_away'));
    });

    it('arms home from the Arm Home button', async () => {
      const { panelService, keypads } = build();

      keypads.receive(NODE, entryControl(6));

      await vi.waitFor(() => expect(panelService.getState().mode).toBe('armed_home'));
    });

    it('needs a valid code to arm when KEYPAD_REQUIRE_CODE_TO_ARM is on', async () => {
      const { panelService, keypads, userRepo, wrote } = build({ requireCodeToArm: true });
      userRepo.create({ name: 'Ada', role: 'administrator', code: '1234' });

      keypads.receive(NODE, entryControl(5));
      await vi.waitFor(() => expect(wrote(indicatorWrite(9, 1, 1))).toBe(true));
      expect(panelService.getState().mode).toBe('disarmed');

      keypads.receive(NODE, entryControl(5, '1234'));
      await vi.waitFor(() => expect(panelService.getState().mode).toBe('armed_away'));
    });

    it('applies a change to the setting without a restart', async () => {
      const { panelService, keypads, userRepo, setting } = build();
      userRepo.create({ name: 'Ada', role: 'administrator', code: '1234' });
      setting.requireCodeToArm = true;

      keypads.receive(NODE, entryControl(5));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(panelService.getState().mode).toBe('disarmed');

      setting.requireCodeToArm = false;
      keypads.receive(NODE, entryControl(5));
      await vi.waitFor(() => expect(panelService.getState().mode).toBe('armed_away'));
    });

    it('ignores an arm request that the panel refuses, such as arming while already armed', async () => {
      const { panelService, keypads } = build();
      await armPanel(panelService, 'armed_away');

      keypads.receive(NODE, entryControl(6));
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(panelService.getState().mode).toBe('armed_away');
    });
  });

  describe('emergency buttons', () => {
    it.each([
      [16, 'fire'],
      [17, 'police'],
      [19, 'medical'],
    ])('event type %i triggers the alarm and says which button', async (eventType, emergency) => {
      const { panelService, keypads, eventRepo } = build();

      keypads.receive(NODE, entryControl(eventType));

      // Medical is silent (Ring spec, Sirens): it is recorded but does not put the panel into alarm.
      if (emergency === 'medical') {
        await vi.waitFor(() => expect(eventRepo.list().some((event) => event.type === 'alarm_triggered')).toBe(true));
        expect(panelService.getState().mode).toBe('disarmed');
      } else {
        await vi.waitFor(() => expect(panelService.getState().mode).toBe('alarm_triggered'));
      }
      expect(eventRepo.list().find((event) => event.type === 'alarm_triggered')?.details).toContain(emergency);
    });
  });

  describe('mirroring the panel on the keypad', () => {
    it('shows the exit delay, then the armed mode', async () => {
      const { panelService, writes, wrote } = build();

      await panelService.arm('armed_away', { source: 'native' });
      expect(writes[0]?.writes).toEqual([indicatorWrite(18, 7, 1)]);

      await vi.waitFor(() => expect(wrote(indicatorWrite(11, 1, 99))).toBe(true));
    });

    it('shows the disarmed mode again after disarming', async () => {
      const { panelService, wrote } = build();
      await armPanel(panelService, 'armed_home');

      await panelService.disarm({ source: 'native' });

      await vi.waitFor(() => expect(wrote(indicatorWrite(2, 1, 99))).toBe(true));
    });

    it('sounds the alarm on the keypad when the alarm triggers', async () => {
      const { panelService, wrote } = build();

      panelService.triggerAlarm({ details: 'test' });

      await vi.waitFor(() => expect(wrote(indicatorWrite(13, 1, 1))).toBe(true));
    });

    it('shows the current state on a keypad that appears or comes back online', async () => {
      const { panelService, keypads, writes } = build();
      await armPanel(panelService, 'armed_home');
      writes.length = 0;

      keypads.updateStatus(NODE, { connectivityStatus: 'offline' });
      expect(writes).toEqual([]);
      keypads.updateStatus(NODE, { connectivityStatus: 'online' });

      await vi.waitFor(() => expect(writes[0]?.writes).toEqual([indicatorWrite(10, 1, 99)]));
      expect(writes).toHaveLength(1);
    });
  });

  describe('not announcing the state when nothing about the panel changed', () => {
    const ARMED_HOME = indicatorWrite(10, 1, 99);
    const DISARMED = indicatorWrite(2, 1, 99);
    const exitDelayWrites = (writes: Array<{ writes: unknown[] }>) =>
      writes.flatMap((entry) => entry.writes as Array<{ property: number }>).filter((write) => write.property === 18);

    it('stays silent for a battery-only update while the keypad is online', async () => {
      const { keypads, writes } = build();

      keypads.updateStatus(NODE, { batteryLevel: 50 });
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(writes).toEqual([]);
    });

    it('stays silent for a battery update after the mode changed', async () => {
      const { panelService, keypads, writes } = build();
      await armPanel(panelService, 'armed_home');
      await vi.waitFor(() => expect(writes.length).toBeGreaterThan(0));
      writes.length = 0;

      keypads.updateStatus(NODE, { batteryLevel: 40 });
      keypads.updateStatus(NODE, { batteryLevel: 39 });
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(writes).toEqual([]);
    });

    it('shows the state once when a keypad is added online, and not at all while it is offline', async () => {
      const { keypads, writes } = build();

      keypads.add(99, ringKeypadV2Adapter);
      await vi.waitFor(() => expect(writes).toEqual([{ nodeId: 99, writes: [DISARMED] }]));

      writes.length = 0;
      keypads.add(98, ringKeypadV2Adapter, { connectivityStatus: 'offline' });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(writes).toEqual([]);

      keypads.updateStatus(98, { connectivityStatus: 'online' });
      await vi.waitFor(() => expect(writes).toEqual([{ nodeId: 98, writes: [DISARMED] }]));
    });

    it('does not repeat the mode when settings change but the mode does not', async () => {
      const { panelService, writes } = build();
      await armPanel(panelService, 'armed_home');
      await vi.waitFor(() => expect(writes.length).toBeGreaterThan(0));
      writes.length = 0;

      panelService.updateModes({ armed_home: { chirpsEnabled: true } });
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(writes).toEqual([]);
    });

    it('does not repeat the mode when a zone is disarmed and the mode stays the same', async () => {
      const { panelService, zoneRepo, writes, wrote } = build();
      await armPanel(panelService, 'armed_home');
      await vi.waitFor(() => expect(wrote(ARMED_HOME)).toBe(true));
      const zone = zoneRepo.create('Downstairs');
      writes.length = 0;

      await panelService.disarmZone(zone.id, { source: 'native', clearedBy: 'Sitter', zoneName: zone.name });
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(panelService.getState().mode).toBe('armed_home');
      expect(writes).toEqual([]);
    });

    it('still shows every real mode change, including arming the same mode again after a disarm', async () => {
      const { panelService, writes, wrote } = build();

      await armPanel(panelService, 'armed_home');
      await vi.waitFor(() => expect(wrote(ARMED_HOME)).toBe(true));
      await panelService.disarm({ source: 'native' });
      await vi.waitFor(() => expect(wrote(DISARMED)).toBe(true));
      writes.length = 0;
      await armPanel(panelService, 'armed_home');

      await vi.waitFor(() => expect(wrote(ARMED_HOME)).toBe(true));
    });

    describe('after a write that did not reach the keypad', () => {
      const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

      it('tries the same mode again on the next update, then stays quiet once it got through', async () => {
        const { panelService, writes, control, wrote } = build({ exitDelayMs: 0 });
        control.failNext = 1;

        await armPanel(panelService, 'armed_home');
        await settle();
        expect(writes).toEqual([]); // the only write was rejected

        panelService.updateModes({ armed_home: { chirpsEnabled: true } });
        await vi.waitFor(() => expect(wrote(ARMED_HOME)).toBe(true));

        writes.length = 0;
        panelService.updateModes({ armed_home: { chirpsEnabled: false } });
        await settle();
        expect(writes).toEqual([]);
      });

      it('sends writes to the keypad in order, so a slow write cannot land after a newer one', async () => {
        const { panelService, writes, control, wrote } = build({ exitDelayMs: 0 });
        let release: () => void = () => undefined;
        control.holdNext = new Promise<void>((resolve) => {
          release = resolve;
        });

        await armPanel(panelService, 'armed_home'); // its write is held in flight
        await panelService.disarm({ source: 'native' }); // a newer state arrives meanwhile
        await settle();
        expect(writes).toEqual([]); // nothing overtook the held write

        release();

        await vi.waitFor(() => expect(writes.map((entry) => entry.writes)).toEqual([[ARMED_HOME], [DISARMED]]));
        expect(wrote(DISARMED)).toBe(true);
        writes.length = 0;
        panelService.updateModes({ disarmed: { chirpsEnabled: true } });
        await settle();
        expect(writes).toEqual([]); // the last write matches what is remembered, so a repeat stays quiet
      });

      it('sends the siren-off write before the new mode, and nothing stale after it', async () => {
        const { panelService, writes, control } = build({ exitDelayMs: 0 });
        const ALARM_ON = indicatorWrite(13, 1, 1);
        const ALARM_OFF = indicatorWrite(13, 1, 0);
        panelService.triggerAlarm({ details: 'test' });
        await vi.waitFor(() => expect(writes.map((entry) => entry.writes)).toEqual([[ALARM_ON]]));
        writes.length = 0;
        let release: () => void = () => undefined;
        control.holdNext = new Promise<void>((resolve) => {
          release = resolve;
        });

        await panelService.disarm({ source: 'native' }); // the siren-off write is now held
        await armPanel(panelService, 'armed_home'); // a newer mode arrives while it is in flight
        await settle();
        release();

        await vi.waitFor(() => expect(writes.at(-1)?.writes).toEqual([ARMED_HOME]));
        const sent = writes.map((entry) => JSON.stringify(entry.writes));
        expect(sent[0]).toBe(JSON.stringify([ALARM_OFF]));
        expect(sent.lastIndexOf(JSON.stringify([ARMED_HOME]))).toBe(sent.length - 1);
      });

      it('resends to a keypad whose online resync failed, on the next update for the same mode', async () => {
        const { panelService, keypads, writes, control, wrote } = build({ exitDelayMs: 0 });
        await armPanel(panelService, 'armed_home');
        await vi.waitFor(() => expect(wrote(ARMED_HOME)).toBe(true));
        keypads.updateStatus(NODE, { connectivityStatus: 'offline' });
        writes.length = 0;

        control.failNext = 1;
        keypads.updateStatus(NODE, { connectivityStatus: 'online' });
        await settle();
        expect(writes).toEqual([]); // the resync write was rejected

        panelService.updateModes({ armed_home: { chirpsEnabled: true } });
        await vi.waitFor(() => expect(wrote(ARMED_HOME)).toBe(true));
      });

      it('stays quiet for the same mode after an online resync that got through', async () => {
        const { panelService, keypads, writes, wrote } = build({ exitDelayMs: 0 });
        await armPanel(panelService, 'armed_home');
        await vi.waitFor(() => expect(wrote(ARMED_HOME)).toBe(true));
        keypads.updateStatus(NODE, { connectivityStatus: 'offline' });
        writes.length = 0;

        keypads.updateStatus(NODE, { connectivityStatus: 'online' });
        await vi.waitFor(() => expect(writes.map((entry) => entry.writes)).toEqual([[ARMED_HOME]]));
        writes.length = 0;
        panelService.updateModes({ armed_home: { chirpsEnabled: true } });
        await settle();

        expect(writes).toEqual([]);
      });
    });

    describe('per-keypad delivery', () => {
      const OTHER = 99;
      const ARMED_AWAY = indicatorWrite(11, 1, 99);
      const ALARM_ON = indicatorWrite(13, 1, 1);
      const ALARM_OFF = indicatorWrite(13, 1, 0);
      const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
      const forNode = (writes: Array<{ nodeId: number; writes: unknown[] }>, nodeId: number) =>
        writes.filter((entry) => entry.nodeId === nodeId).map((entry) => entry.writes);
      /** Adds the second keypad online and waits for it to be shown the current (disarmed) state, then clears the log. */
      const addOther = async (keypads: KeypadService, writes: Array<{ nodeId: number; writes: unknown[] }>) => {
        keypads.add(OTHER, ringKeypadV2Adapter);
        await vi.waitFor(() => expect(forNode(writes, OTHER)).toEqual([[DISARMED]]));
        writes.length = 0;
      };
      const held = () => {
        let release: () => void = () => undefined;
        const promise = new Promise<void>((resolve) => {
          release = resolve;
        });
        return { promise, release: () => release() };
      };

      it('does not let a slow keypad hold up the others', async () => {
        const { panelService, keypads, writes, control } = build({ exitDelayMs: 0 });
        await addOther(keypads, writes);
        const slow = held();
        control.onlyNode = NODE;
        control.holdNext = slow.promise;

        await armPanel(panelService, 'armed_home'); // NODE's write is held in flight
        await vi.waitFor(() => expect(forNode(writes, OTHER)).toEqual([[ARMED_HOME]]));
        await panelService.disarm({ source: 'native' }); // a newer state arrives meanwhile

        // The healthy keypad gets it at once, while the slow one is still busy with the old write.
        await vi.waitFor(() => expect(forNode(writes, OTHER)).toEqual([[ARMED_HOME], [DISARMED]]));
        expect(forNode(writes, NODE)).toEqual([]);

        slow.release();
        await vi.waitFor(() => expect(forNode(writes, NODE)).toEqual([[ARMED_HOME], [DISARMED]]));
      });

      it('sends one keypad its held write and then only the newest state, never a stale one', async () => {
        const { panelService, writes, control } = build({ exitDelayMs: 0 });
        const slow = held();
        control.holdNext = slow.promise;

        await armPanel(panelService, 'armed_home'); // held
        await panelService.disarm({ source: 'native' }); // superseded before it is ever written
        await armPanel(panelService, 'armed_away');
        await settle();
        slow.release();

        await vi.waitFor(() => expect(forNode(writes, NODE).at(-1)).toEqual([ARMED_AWAY]));
        expect(forNode(writes, NODE)).toEqual([[ARMED_HOME], [ARMED_AWAY]]);
      });

      it('leaves an offline keypad alone until it comes back, then shows it the current state', async () => {
        const { panelService, keypads, writes } = build({ exitDelayMs: 0 });
        keypads.add(OTHER, ringKeypadV2Adapter, { connectivityStatus: 'offline' });

        await armPanel(panelService, 'armed_home');
        await vi.waitFor(() => expect(forNode(writes, NODE)).toEqual([[ARMED_HOME]]));
        await settle();
        expect(forNode(writes, OTHER)).toEqual([]);

        keypads.updateStatus(OTHER, { connectivityStatus: 'online' });
        await vi.waitFor(() => expect(forNode(writes, OTHER)).toEqual([[ARMED_HOME]]));
      });

      it('stops the siren on a keypad that was shown the alarm by a resync, without adding one for the others', async () => {
        const { panelService, keypads, writes, attempts, control } = build({ exitDelayMs: 0 });
        keypads.add(OTHER, ringKeypadV2Adapter, { connectivityStatus: 'offline' });
        const first = held();
        control.onlyNode = NODE;
        control.holdNext = first.promise;
        await armPanel(panelService, 'armed_home'); // NODE's write is held, and everything behind it with it
        await vi.waitFor(() => expect(attempts.some((a) => a.nodeId === NODE)).toBe(true));
        panelService.triggerAlarm({ details: 'test' });
        keypads.updateStatus(OTHER, { connectivityStatus: 'online' });
        const second = held();
        control.onlyNode = OTHER; // the resync's write to the returning keypad is the slow one
        control.holdNext = second.promise;
        first.release();
        await vi.waitFor(() =>
          expect(attempts.some((a) => a.nodeId === OTHER && JSON.stringify(a.writes) === JSON.stringify([ALARM_ON]))).toBe(true),
        );

        await panelService.disarm({ source: 'native' }); // the alarm ends while that resync write is in flight
        second.release();

        await vi.waitFor(() => expect(forNode(writes, OTHER).at(-1)).toEqual([DISARMED]));
        expect(forNode(writes, OTHER)).toEqual([[ALARM_ON], [ALARM_OFF], [DISARMED]]);
        await vi.waitFor(() => expect(forNode(writes, NODE).at(-1)).toEqual([DISARMED]));
        const nodeSirenOffs = forNode(writes, NODE).filter((w) => JSON.stringify(w) === JSON.stringify([ALARM_OFF]));
        expect(nodeSirenOffs.length).toBeLessThanOrEqual(1);
      });

      it('still shows a pending alarm on the other keypads without stopping a siren that was never on', async () => {
        const { panelService, keypads, writes, control } = build({ exitDelayMs: 0 });
        await addOther(keypads, writes);
        const slow = held();
        control.onlyNode = NODE;
        control.holdNext = slow.promise;
        await armPanel(panelService, 'armed_home'); // NODE's write is held
        await vi.waitFor(() => expect(forNode(writes, OTHER)).toEqual([[ARMED_HOME]]));

        panelService.triggerAlarm({ details: 'test' });

        await vi.waitFor(() => expect(forNode(writes, OTHER)).toEqual([[ARMED_HOME], [ALARM_ON]]));
        slow.release();
        await vi.waitFor(() => expect(forNode(writes, NODE).at(-1)).toEqual([ALARM_ON]));
        expect(writes.some((entry) => JSON.stringify(entry.writes) === JSON.stringify([ALARM_OFF]))).toBe(false);
      });

      it('retries only the keypad whose write failed on the next update for the same mode', async () => {
        const { panelService, keypads, writes, control } = build({ exitDelayMs: 0 });
        await addOther(keypads, writes);
        control.onlyNode = OTHER;
        control.failNext = 1;

        await armPanel(panelService, 'armed_home');
        await vi.waitFor(() => expect(forNode(writes, NODE)).toEqual([[ARMED_HOME]]));
        await settle();
        expect(forNode(writes, OTHER)).toEqual([]); // its write was rejected
        writes.length = 0;

        panelService.updateModes({ armed_home: { chirpsEnabled: true } });
        await vi.waitFor(() => expect(forNode(writes, OTHER)).toEqual([[ARMED_HOME]]));
        await settle();
        expect(forNode(writes, NODE)).toEqual([]); // it already shows the mode, so it is not written to again
      });

      it('still shows the current state when alarm_off is rejected, then retries alarm_off on the next update', async () => {
        const { panelService, writes, control } = build({ exitDelayMs: 0 });
        panelService.triggerAlarm({ details: 'test' });
        await vi.waitFor(() => expect(forNode(writes, NODE)).toEqual([[ALARM_ON]]));
        control.failNext = 1; // the alarm_off write is rejected

        await panelService.disarm({ source: 'native' });

        // The current state is still shown in that pass.
        await vi.waitFor(() => expect(forNode(writes, NODE)).toEqual([[ALARM_ON], [DISARMED]]));
        // The siren may still be on, so the next update for the same mode retries alarm_off.
        panelService.updateModes({ disarmed: { chirpsEnabled: true } });
        await vi.waitFor(() => expect(forNode(writes, NODE)).toEqual([[ALARM_ON], [DISARMED], [ALARM_OFF], [DISARMED]]));
        // It got through, so the flag is clear and a further same-mode update is quiet again.
        writes.length = 0;
        panelService.updateModes({ disarmed: { chirpsEnabled: false } });
        await settle();
        expect(writes).toEqual([]);
      });

      it('stops the siren after an alarm write that failed, since that write may still have reached the keypad', async () => {
        const { panelService, writes, attempts, control } = build({ exitDelayMs: 0 });
        control.failNext = 1; // the alarm write is rejected
        panelService.triggerAlarm({ details: 'test' });
        await vi.waitFor(() =>
          expect(attempts.some((a) => JSON.stringify(a.writes) === JSON.stringify([ALARM_ON]))).toBe(true),
        );
        await settle();
        expect(writes).toEqual([]);

        await panelService.disarm({ source: 'native' });

        await vi.waitFor(() => expect(forNode(writes, NODE)).toEqual([[ALARM_OFF], [DISARMED]]));
      });

      it('keeps an unconfirmed siren across an offline spell and stops it when the keypad returns', async () => {
        const { panelService, keypads, writes, attempts, control } = build({ exitDelayMs: 0 });
        control.failNext = 1; // the alarm write is rejected
        panelService.triggerAlarm({ details: 'test' });
        await vi.waitFor(() => expect(attempts.length).toBeGreaterThan(0));
        await settle();
        keypads.updateStatus(NODE, { connectivityStatus: 'offline' });
        await panelService.disarm({ source: 'native' });
        await settle();
        expect(writes).toEqual([]); // nothing is written to an offline keypad

        keypads.updateStatus(NODE, { connectivityStatus: 'online' });

        await vi.waitFor(() => expect(forNode(writes, NODE)).toEqual([[ALARM_OFF], [DISARMED]]));
      });

      it('shows a keypad that comes online during a countdown the mode once the countdown ends', async () => {
        const { panelService, keypads, writes } = build();
        await panelService.arm('armed_home', { source: 'native' }); // the 30 ms exit delay starts

        keypads.add(OTHER, ringKeypadV2Adapter);

        await vi.waitFor(() => expect(forNode(writes, OTHER).at(-1)).toEqual([ARMED_HOME]));
        const first = forNode(writes, OTHER)[0] as Array<{ property: number }>;
        expect(first[0]?.property).toBe(18); // it was shown the countdown first
      });
    });

    it('still passes the exit-delay countdown through each time it starts', async () => {
      const { panelService, writes } = build({ exitDelayMs: 60_000 });

      await panelService.arm('armed_home', { source: 'native' });
      await vi.waitFor(() => expect(exitDelayWrites(writes)).toHaveLength(1));
      await panelService.disarm({ source: 'native' });
      await panelService.arm('armed_home', { source: 'native' });

      await vi.waitFor(() => expect(exitDelayWrites(writes)).toHaveLength(2));
      panelService.stop();
    });
  });
});
