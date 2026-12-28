import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { createDatabase, runMigrations } from '../../src/db/schema.js';

const ALL_TABLES = [
  'zones',
  'users',
  'sensor_devices',
  'security_events',
  'alarm_panel',
  'lockout_policy',
  'ha_links',
];

describe('db schema', () => {
  it('creates every table from data-model.md', () => {
    const db = createDatabase(':memory:');
    const tableNames = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]
    ).map((row) => row.name);

    for (const table of ALL_TABLES) {
      expect(tableNames).toContain(table);
    }
  });

  it('records the applied migration and is idempotent on re-run', () => {
    const db = createDatabase(':memory:');
    const applied = db.prepare('SELECT id FROM schema_migrations').all();
    expect(applied).toEqual([{ id: '001_init' }, { id: '002_panel_armed_mode' }, { id: '003_panel_disarmed_zones' }, { id: '004_config_panel' }, { id: '005_keypad_settings' }, { id: '006_enrolled_locks' }, { id: '007_placements_and_mode_config' }, { id: '008_panel_bypassed_devices' }, { id: '009_alarm_events' }, { id: '010_sirens_and_tamper' }, { id: '011_installer_role_and_duress_code' }, { id: '012_guest_schedules' }, { id: '013_history_fields' }, { id: '014_mode_schedules' }, { id: '015_lock_automation' }, { id: '016_keypad_chirps' }, { id: '017_per_sensor_entry_settings' }, { id: '018_quick_exit' }, { id: '019_keypad_code_rejected' }]);

    // Running again must not error (CREATE TABLE would fail if re-applied) or duplicate rows.
    expect(() => runMigrations(db)).not.toThrow();
    expect(db.prepare('SELECT id FROM schema_migrations').all()).toEqual([
      { id: '001_init' },
      { id: '002_panel_armed_mode' },
      { id: '003_panel_disarmed_zones' },
      { id: '004_config_panel' },
      { id: '005_keypad_settings' },
      { id: '006_enrolled_locks' },
      { id: '007_placements_and_mode_config' },
      { id: '008_panel_bypassed_devices' },
      { id: '009_alarm_events' },
      { id: '010_sirens_and_tamper' },
      { id: '011_installer_role_and_duress_code' },
      { id: '012_guest_schedules' },
      { id: '013_history_fields' },
      { id: '014_mode_schedules' },
      { id: '015_lock_automation' },
      { id: '016_keypad_chirps' }, { id: '017_per_sensor_entry_settings' }, { id: '018_quick_exit' }, { id: '019_keypad_code_rejected' },
    ]);
  });

  it('upgrades an existing database, keeping its panel row and defaulting armed_mode to null', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    // Reproduce a database created before migration 002 by applying only 001 by hand.
    runMigrations(db);
    db.exec('DROP TABLE alarm_panel');
    db.exec(`CREATE TABLE alarm_panel (
      id TEXT PRIMARY KEY CHECK (id = 'panel'),
      mode TEXT NOT NULL, pending_delay_ends_at INTEGER, triggered_by TEXT, updated_at INTEGER NOT NULL)`);
    db.prepare("INSERT INTO alarm_panel VALUES ('panel', 'armed_away', NULL, NULL, 1)").run();
    db.prepare("DELETE FROM schema_migrations WHERE id = '002_panel_armed_mode'").run();

    runMigrations(db);

    expect(db.prepare('SELECT mode, armed_mode FROM alarm_panel').get()).toEqual({ mode: 'armed_away', armed_mode: null });
    expect(() => db.prepare("UPDATE alarm_panel SET armed_mode = 'bogus'").run()).toThrow();
  });

  it('preserves existing history when adding keypad rejection fields', () => {
    const db = createDatabase(':memory:');
    // Restore the security_events schema from before migration 019.
    db.exec(`
      DROP INDEX idx_security_events_keypad_node;
      ALTER TABLE security_events DROP COLUMN keypad_node_id;
      ALTER TABLE security_events DROP COLUMN attempt_count;
      ALTER TABLE security_events DROP COLUMN last_attempt_at;
      DELETE FROM schema_migrations WHERE id = '019_keypad_code_rejected';
      INSERT INTO security_events (id, type, source, occurred_at, actor)
      VALUES ('existing-event', 'armed', 'system', 1000, 'System');
    `);
    const selectHistory = db.prepare('SELECT * FROM security_events WHERE id = ?');
    const previous = selectHistory.get('existing-event') as Record<string, unknown>;

    runMigrations(db);

    expect(selectHistory.get('existing-event')).toEqual({
      ...previous,
      keypad_node_id: null,
      attempt_count: null,
      last_attempt_at: null,
    });
  });

  it('requires a positive attempt count when a keypad rejection count is stored', () => {
    const db = createDatabase(':memory:');
    const insert = db.prepare(`
      INSERT INTO security_events (id, type, source, occurred_at, keypad_node_id, attempt_count, last_attempt_at)
      VALUES ('rejection', 'keypad_code_rejected', 'system', 1000, 12, ?, 1000)
    `);

    expect(() => insert.run(0)).toThrow(/CHECK constraint failed/);
    expect(() => insert.run(1)).not.toThrow();
  });

  it('enforces foreign keys between zones and sensor_devices', () => {
    const db = createDatabase(':memory:');
    expect(() =>
      db
        .prepare(
          `INSERT INTO sensor_devices
             (id, zwave_node_id, zone_id, name, category, current_state, connectivity_status, updated_at)
           VALUES ('sensor-1', 1, 'missing-zone', 'Front Door', 'intrusion', 'normal', 'online', 0)`,
        )
        .run(),
    ).toThrow(/FOREIGN KEY constraint failed/);
  });

  it('rejects a sensor_devices.category value outside the documented enum', () => {
    const db = createDatabase(':memory:');
    db.prepare("INSERT INTO zones (id, name, created_at) VALUES ('zone-1', 'Garage', 0)").run();

    expect(() =>
      db
        .prepare(
          `INSERT INTO sensor_devices
             (id, zwave_node_id, zone_id, name, category, current_state, connectivity_status, updated_at)
           VALUES ('sensor-1', 1, 'zone-1', 'Garage Door', 'not-a-real-category', 'normal', 'online', 0)`,
        )
        .run(),
    ).toThrow(/CHECK constraint failed/);
  });

  it('only allows the fixed singleton id on alarm_panel and lockout_policy', () => {
    const db = createDatabase(':memory:');

    expect(() =>
      db
        .prepare("INSERT INTO alarm_panel (id, mode, updated_at) VALUES ('not-panel', 'disarmed', 0)")
        .run(),
    ).toThrow(/CHECK constraint failed/);

    expect(() =>
      db.prepare("INSERT INTO alarm_panel (id, mode, updated_at) VALUES ('panel', 'disarmed', 0)").run(),
    ).not.toThrow();

    expect(() =>
      db.prepare("INSERT INTO lockout_policy (id) VALUES ('not-policy')").run(),
    ).toThrow(/CHECK constraint failed/);
  });
});
