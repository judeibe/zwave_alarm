import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { Repository } from '../db/repository.js';

export const SECURITY_EVENT_TYPES = [
  'armed',
  'disarmed',
  'breach',
  'alarm_triggered',
  'alarm_cleared',
  'device_fault',
  'lockout',
  'guest_code_used',
  // History kinds added in phase 5 (Ring spec, HistoryEvent):
  'bypassed',
  'tamper',
  'tamper_cleared',
  'siren_silenced',
  'code_added',
  'code_changed',
  'code_removed',
  'duress_code_set',
  'duress_code_removed',
  'guest_schedule_added',
  'guest_schedule_updated',
  'guest_schedule_removed',
  'mode_schedule_added',
  'mode_schedule_updated',
  'mode_schedule_removed',
  'mode_schedule_applied',
  'mode_schedule_skipped',
  // Locks (phase 6a):
  'lock_locked',
  'lock_unlocked',
  'lock_jammed',
  'lock_offline',
  'lock_online',
  // A code typed on a keypad was refused (unknown, locked or expired); collapsed per keypad per window:
  'keypad_code_rejected',
] as const;
export type SecurityEventType = (typeof SECURITY_EVENT_TYPES)[number];
export type SecurityEventSource = 'user' | 'home_assistant' | 'system';

/** Rejected keypad codes from one keypad within this long of the first are one event (see `recordKeypadCodeRejected`). */
export const KEYPAD_REJECTION_WINDOW_MS = 60_000;

/** The spec's HistoryEvent: an append-only log of who did what to which device (FR-011). */
export interface SecurityEvent {
  id: string;
  type: SecurityEventType;
  source: SecurityEventSource;
  sourceUserId: string | null;
  relatedZoneId: string | null;
  relatedSensorId: string | null;
  details: string | null;
  occurredAt: number;
  /** Display name of who did it: a user, "Home Assistant", "Schedule: <name>" or "System". */
  actor: string | null;
  /** The device concerned: a sensor id, or `node-<n>` for a lock, siren or keypad. Survives deleting the device. */
  deviceId: string | null;
  deviceName: string | null;
  /** The keypad's Z-Wave node id. Only on `keypad_code_rejected`, otherwise null. */
  keypadNodeId: number | null;
  /** Rejected codes in this event's window (`occurredAt` is when the window opened). Only on `keypad_code_rejected`. */
  attemptCount: number | null;
  /** When the latest rejected code in the window was entered (epoch ms). Only on `keypad_code_rejected`. */
  lastAttemptAt: number | null;
}

export interface RecordSecurityEventInput {
  type: SecurityEventType;
  source: SecurityEventSource;
  sourceUserId?: string | null;
  relatedZoneId?: string | null;
  relatedSensorId?: string | null;
  details?: string | null;
  /** Defaults to the user's name, "Home Assistant" or "System", from `sourceUserId` / `source`. */
  actor?: string | null;
  /** Defaults to `relatedSensorId`. */
  deviceId?: string | null;
  /** Defaults to the sensor's name when `deviceId` is a sensor. */
  deviceName?: string | null;
}

export interface ListSecurityEventsOptions {
  /** Only return events at or after this timestamp (epoch ms). */
  since?: number;
  /** Only return events before this timestamp (epoch ms). */
  until?: number;
  /** Only these event types. */
  types?: SecurityEventType[];
  deviceId?: string;
  /** Only events caused by this user. */
  userId?: string;
  /** Paging cursor: an event id; returns only events older than it. */
  before?: string;
  /** Caps the number of rows returned (default and maximum 500). */
  limit?: number;
}

export const MAX_EVENT_PAGE = 500;

interface SecurityEventRow {
  id: string;
  type: SecurityEventType;
  source: SecurityEventSource;
  source_user_id: string | null;
  related_zone_id: string | null;
  related_sensor_id: string | null;
  details: string | null;
  occurred_at: number;
  actor: string | null;
  device_id: string | null;
  device_name: string | null;
  keypad_node_id: number | null;
  attempt_count: number | null;
  last_attempt_at: number | null;
}

function toDomain(row: SecurityEventRow): SecurityEvent {
  return {
    id: row.id,
    type: row.type,
    source: row.source,
    sourceUserId: row.source_user_id,
    relatedZoneId: row.related_zone_id,
    relatedSensorId: row.related_sensor_id,
    details: row.details,
    occurredAt: row.occurred_at,
    actor: row.actor,
    deviceId: row.device_id,
    deviceName: row.device_name,
    keypadNodeId: row.keypad_node_id,
    attemptCount: row.attempt_count,
    lastAttemptAt: row.last_attempt_at,
  };
}

function rejectionDetails(attempts: number): string {
  return attempts === 1 ? 'Code rejected at keypad' : `Code rejected at keypad (${String(attempts)} attempts)`;
}

/**
 * Repository for the `security_events` table (data-model.md's SecurityEvent
 * entity). Append-only: no delete, and no update except that a `keypad_code_rejected` event's attempt count rises
 * while its window is open.
 *
 * Emits `'event_recorded'` (the new SecurityEvent) on every `record()` call
 * so `src/api/ws-broadcaster.ts` (T029) can push `event.recorded` to
 * WebSocket clients without every caller (PanelService, SensorMapper,
 * LockoutService, routes) needing to broadcast it themselves.
 */
export class EventRepository extends Repository {
  constructor(db: Database.Database) {
    super(db);
  }

  /** Appends a new SecurityEvent, stamping `occurredAt` with the current time and filling actor and device names. */
  record(input: RecordSecurityEventInput): SecurityEvent {
    if (!(SECURITY_EVENT_TYPES as readonly string[]).includes(input.type)) {
      throw new Error(`unknown security event type "${input.type}"`);
    }
    const sourceUserId = input.sourceUserId ?? null;
    const relatedSensorId = input.relatedSensorId ?? null;
    const deviceId = input.deviceId ?? relatedSensorId;
    const event: SecurityEvent = {
      id: randomUUID(),
      type: input.type,
      source: input.source,
      sourceUserId,
      relatedZoneId: input.relatedZoneId ?? null,
      relatedSensorId,
      details: input.details ?? null,
      occurredAt: Date.now(),
      actor: input.actor ?? this.defaultActor(input.source, sourceUserId),
      deviceId,
      deviceName: input.deviceName ?? this.defaultDeviceName(deviceId),
      keypadNodeId: null,
      attemptCount: null,
      lastAttemptAt: null,
    };
    this.run(
      `INSERT INTO security_events
         (id, type, source, source_user_id, related_zone_id, related_sensor_id, details, occurred_at,
          actor, device_id, device_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      event.id,
      event.type,
      event.source,
      event.sourceUserId,
      event.relatedZoneId,
      event.relatedSensorId,
      event.details,
      event.occurredAt,
      event.actor,
      event.deviceId,
      event.deviceName,
    );
    this.emit('event_recorded', event);
    return event;
  }

  /**
   * Records that a code typed on a keypad was refused. A keypad sends only the code, never who typed it, so the
   * event says nothing about whose code it was or why it failed (that a code matched a locked or expired account
   * would tell whoever reads the history that a guess was close). The entered code is not an input here at all.
   *
   * Attempts from the same keypad within `KEYPAD_REJECTION_WINDOW_MS` of the window's first attempt update that
   * event's `attemptCount` instead of adding rows; the next attempt after the window opens a new event. The
   * lookup and write run in one immediate transaction, so concurrent attempts (even from another process on the
   * same database) cannot each open a window or lose a count. For that, a clock passed as `now` is read inside the
   * transaction. An event stamped later than this attempt (the system clock stepped back) is never reused.
   *
   * `'event_recorded'` is emitted only when a window opens: a later attempt changes an existing event, and
   * pushing the same id again would show up as a duplicate to clients that append.
   */
  recordKeypadCodeRejected(
    nodeId: number,
    options: { deviceName?: string | null; now?: number | (() => number) } = {},
  ): { event: SecurityEvent; opened: boolean } {
    const result = this.transaction((): { event: SecurityEvent; opened: boolean } => {
      const now = typeof options.now === 'function' ? options.now() : (options.now ?? Date.now());
      const open = this.get<SecurityEventRow>(
        `SELECT * FROM security_events
          WHERE type = 'keypad_code_rejected' AND keypad_node_id = ? AND occurred_at > ? AND occurred_at <= ?
          ORDER BY occurred_at DESC, rowid DESC LIMIT 1`,
        nodeId,
        now - KEYPAD_REJECTION_WINDOW_MS,
        now,
      );
      if (open) {
        const attempts = (open.attempt_count ?? 1) + 1;
        const lastAttemptAt = Math.max(now, open.last_attempt_at ?? open.occurred_at);
        this.run(
          'UPDATE security_events SET attempt_count = ?, last_attempt_at = ?, details = ? WHERE id = ?',
          attempts,
          lastAttemptAt,
          rejectionDetails(attempts),
          open.id,
        );
        return {
          event: { ...toDomain(open), attemptCount: attempts, lastAttemptAt, details: rejectionDetails(attempts) },
          opened: false,
        };
      }
      const event: SecurityEvent = {
        id: randomUUID(),
        type: 'keypad_code_rejected',
        source: 'system',
        sourceUserId: null,
        relatedZoneId: null,
        relatedSensorId: null,
        details: rejectionDetails(1),
        occurredAt: now,
        actor: 'System',
        deviceId: `node-${String(nodeId)}`,
        deviceName: options.deviceName ?? null,
        keypadNodeId: nodeId,
        attemptCount: 1,
        lastAttemptAt: now,
      };
      this.run(
        `INSERT INTO security_events
           (id, type, source, source_user_id, related_zone_id, related_sensor_id, details, occurred_at,
            actor, device_id, device_name, keypad_node_id, attempt_count, last_attempt_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        event.id,
        event.type,
        event.source,
        event.sourceUserId,
        event.relatedZoneId,
        event.relatedSensorId,
        event.details,
        event.occurredAt,
        event.actor,
        event.deviceId,
        event.deviceName,
        event.keypadNodeId,
        event.attemptCount,
        event.lastAttemptAt,
      );
      return { event, opened: true };
    }).immediate();
    if (result.opened) {
      this.emit('event_recorded', result.event);
    }
    return result;
  }

  private defaultActor(source: SecurityEventSource, userId: string | null): string | null {
    if (userId !== null) {
      const user = this.get<{ name: string }>('SELECT name FROM users WHERE id = ?', userId);
      if (user) {
        return user.name;
      }
    }
    return source === 'home_assistant' ? 'Home Assistant' : source === 'system' ? 'System' : null;
  }

  private defaultDeviceName(deviceId: string | null): string | null {
    if (deviceId === null) {
      return null;
    }
    return this.get<{ name: string }>('SELECT name FROM sensor_devices WHERE id = ?', deviceId)?.name ?? null;
  }

  /** Looks up a single SecurityEvent by id (e.g. resolving AlarmPanel.triggeredBy's related zone/sensor). */
  findById(id: string): SecurityEvent | undefined {
    const row = this.get<SecurityEventRow>('SELECT * FROM security_events WHERE id = ?', id);
    return row ? toDomain(row) : undefined;
  }

  /**
   * Returns events newest-first, optionally filtered, and capped at `limit` (default and maximum 500). Page by
   * passing the last event's id as `before`.
   */
  list(options: ListSecurityEventsOptions = {}): SecurityEvent[] {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (options.since !== undefined) {
      clauses.push('occurred_at >= ?');
      params.push(options.since);
    }
    if (options.until !== undefined) {
      clauses.push('occurred_at < ?');
      params.push(options.until);
    }
    if (options.types && options.types.length > 0) {
      clauses.push(`type IN (${options.types.map(() => '?').join(', ')})`);
      params.push(...options.types);
    }
    if (options.deviceId !== undefined) {
      clauses.push('device_id = ?');
      params.push(options.deviceId);
    }
    if (options.userId !== undefined) {
      clauses.push('source_user_id = ?');
      params.push(options.userId);
    }
    if (options.before !== undefined) {
      const cursor = this.get<{ occurred_at: number; rid: number }>(
        'SELECT occurred_at, rowid AS rid FROM security_events WHERE id = ?',
        options.before,
      );
      if (cursor) {
        clauses.push('(occurred_at < ? OR (occurred_at = ? AND rowid < ?))');
        params.push(cursor.occurred_at, cursor.occurred_at, cursor.rid);
      } else {
        return []; // an unknown cursor pages past everything
      }
    }

    let sql = 'SELECT * FROM security_events';
    if (clauses.length > 0) {
      sql += ` WHERE ${clauses.join(' AND ')}`;
    }
    sql += ' ORDER BY occurred_at DESC, rowid DESC LIMIT ?';
    params.push(Math.min(options.limit ?? MAX_EVENT_PAGE, MAX_EVENT_PAGE));

    return this.all<SecurityEventRow>(sql, ...params).map(toDomain);
  }
}
