import Database from 'better-sqlite3';

/**
 * Timestamps are stored as Unix epoch milliseconds (INTEGER) throughout —
 * cheap to sort/compare in SQLite; repositories convert to ISO strings at the API boundary.
 */

interface Migration {
  id: string;
  sql: string;
  /**
   * Rebuilds a table other tables point at (SQLite cannot alter a CHECK constraint). Foreign keys are switched
   * off around the migration, as SQLite's own table-rebuild procedure requires, and checked again afterwards.
   */
  foreignKeysOff?: boolean;
}

// Table creation order respects FOREIGN KEY targets (a table must be created
// before anything that references it), per data-model.md's entity relationships.
const MIGRATIONS: Migration[] = [
  {
    id: '001_init',
    sql: `
      CREATE TABLE zones (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('administrator', 'member', 'guest')),
        credential_hash TEXT NOT NULL,
        guest_expires_at INTEGER,
        guest_zone_id TEXT REFERENCES zones(id),
        failed_attempt_count INTEGER NOT NULL DEFAULT 0,
        locked_until INTEGER,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE sensor_devices (
        id TEXT PRIMARY KEY,
        zwave_node_id INTEGER NOT NULL,
        zone_id TEXT NOT NULL REFERENCES zones(id),
        name TEXT NOT NULL,
        category TEXT NOT NULL CHECK (category IN ('intrusion', 'life-safety')),
        current_state TEXT NOT NULL CHECK (current_state IN ('normal', 'breached')),
        battery_level INTEGER,
        connectivity_status TEXT NOT NULL CHECK (connectivity_status IN ('online', 'offline')),
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE security_events (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL CHECK (type IN (
          'armed', 'disarmed', 'breach', 'alarm_triggered', 'alarm_cleared',
          'device_fault', 'lockout', 'guest_code_used'
        )),
        source TEXT NOT NULL CHECK (source IN ('user', 'home_assistant', 'system')),
        source_user_id TEXT REFERENCES users(id),
        related_zone_id TEXT REFERENCES zones(id),
        related_sensor_id TEXT REFERENCES sensor_devices(id),
        details TEXT,
        occurred_at INTEGER NOT NULL
      );

      CREATE TABLE alarm_panel (
        id TEXT PRIMARY KEY CHECK (id = 'panel'),
        mode TEXT NOT NULL CHECK (mode IN (
          'disarmed', 'arming', 'armed_away', 'armed_home', 'alarm_pending', 'alarm_triggered'
        )),
        pending_delay_ends_at INTEGER,
        triggered_by TEXT REFERENCES security_events(id),
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE lockout_policy (
        id TEXT PRIMARY KEY CHECK (id = 'policy'),
        failed_attempt_threshold INTEGER NOT NULL DEFAULT 5,
        cooldown_seconds INTEGER NOT NULL DEFAULT 300,
        on_threshold_exceeded TEXT NOT NULL CHECK (on_threshold_exceeded IN ('lockout', 'trigger_alarm'))
          DEFAULT 'lockout'
      );

      CREATE TABLE ha_links (
        id TEXT PRIMARY KEY,
        api_token_hash TEXT NOT NULL,
        label TEXT NOT NULL,
        connection_status TEXT NOT NULL CHECK (connection_status IN ('connected', 'disconnected')),
        last_seen_at INTEGER,
        created_at INTEGER NOT NULL,
        user_id TEXT NOT NULL REFERENCES users(id)
      );

      CREATE INDEX idx_sensor_devices_zone_id ON sensor_devices(zone_id);
      CREATE INDEX idx_security_events_occurred_at ON security_events(occurred_at);
      CREATE INDEX idx_ha_links_user_id ON ha_links(user_id);
    `,
  },
  {
    // The mode the panel is armed (or arming) towards. Without it a restart during the exit delay
    // can't tell armed_away from armed_home, and an alarm clearing back to "armed" can't either.
    id: '002_panel_armed_mode',
    sql: `
      ALTER TABLE alarm_panel ADD COLUMN armed_mode TEXT
        CHECK (armed_mode IN ('armed_away', 'armed_home'));
    `,
  },
  {
    // Zones a zone-restricted guest has disarmed while the panel as a whole stays armed (FR-010a).
    // Cleared whenever the panel is fully disarmed or armed again.
    id: '003_panel_disarmed_zones',
    sql: `
      CREATE TABLE panel_disarmed_zones (
        zone_id TEXT PRIMARY KEY REFERENCES zones(id) ON DELETE CASCADE,
        disarmed_at INTEGER NOT NULL,
        disarmed_by TEXT REFERENCES users(id) ON DELETE SET NULL
      );
    `,
  },
  {
    // Configuration panel (contracts/config-panel-api.md): zone description, the HA person/user a
    // service user is linked to, and users that exist before a code is set (credential_hash = '',
    // which verifyCredential never matches).
    id: '004_config_panel',
    sql: `
      ALTER TABLE zones ADD COLUMN description TEXT;
      ALTER TABLE users ADD COLUMN ha_person_id TEXT;
      ALTER TABLE users ADD COLUMN ha_user_id TEXT;
      CREATE UNIQUE INDEX idx_users_ha_person_id ON users(ha_person_id) WHERE ha_person_id IS NOT NULL;
    `,
  },
  {
    // Keypad behaviour an administrator can change at runtime. NULL means "not chosen yet": the
    // service falls back to its KEYPAD_REQUIRE_CODE_TO_ARM environment default.
    id: '005_keypad_settings',
    sql: `
      CREATE TABLE keypad_settings (
        id TEXT PRIMARY KEY CHECK (id = 'settings'),
        require_code_to_arm INTEGER CHECK (require_code_to_arm IN (0, 1))
      );
    `,
  },
  {
    // Z-Wave locks an administrator has added to the alarm system. A Schlage lock that is merely
    // paired with the controller is not listed here and is never exposed to clients.
    id: '006_enrolled_locks',
    sql: `
      CREATE TABLE enrolled_locks (
        zwave_node_id INTEGER PRIMARY KEY,
        enrolled_at INTEGER NOT NULL
      );
    `,
  },
  {
    // Ring spec phase 1: where a sensor sits (decides entry delay vs instant alarm), which armed modes it
    // covers, and per-mode entry/exit delays. Existing intrusion sensors become MAIN_DOOR, armed in both
    // modes, which is how they behaved before (every intrusion sensor got the entry delay).
    id: '007_placements_and_mode_config',
    sql: `
      ALTER TABLE sensor_devices ADD COLUMN placement TEXT
        CHECK (placement IN ('MAIN_DOOR', 'SECONDARY_DOOR', 'WINDOW', 'ENTRYWAY', 'ROOM', 'GLASS_BREAK'));
      ALTER TABLE sensor_devices ADD COLUMN armed_home INTEGER NOT NULL DEFAULT 1 CHECK (armed_home IN (0, 1));
      ALTER TABLE sensor_devices ADD COLUMN armed_away INTEGER NOT NULL DEFAULT 1 CHECK (armed_away IN (0, 1));
      ALTER TABLE sensor_devices ADD COLUMN alerts_only INTEGER NOT NULL DEFAULT 0 CHECK (alerts_only IN (0, 1));
      UPDATE sensor_devices SET placement = 'MAIN_DOOR' WHERE category = 'intrusion';

      CREATE TABLE mode_config (
        mode TEXT PRIMARY KEY CHECK (mode IN ('armed_home', 'armed_away')),
        entry_delay_sec INTEGER NOT NULL CHECK (entry_delay_sec BETWEEN 0 AND 180),
        exit_delay_sec INTEGER NOT NULL CHECK (exit_delay_sec BETWEEN 0 AND 180)
      );
    `,
  },
  {
    // The arm session's bypassed sensors (Ring spec, Arming): set when arming starts, cleared on disarm.
    id: '008_panel_bypassed_devices',
    sql: `
      ALTER TABLE alarm_panel ADD COLUMN bypassed_device_ids TEXT NOT NULL DEFAULT '[]';
    `,
  },
  {
    // Ring spec phase 3: alarm events with their siren and monitoring-dispatch lifecycle, and which kind of
    // life-safety event a life-safety sensor raises (smoke, CO or flood/freeze).
    id: '009_alarm_events',
    sql: `
      CREATE TABLE alarm_events (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL CHECK (type IN (
          'BURGLARY', 'SMOKE', 'CO', 'PANIC', 'FIRE_MEDICAL', 'DURESS', 'SOS', 'FLOOD_FREEZE'
        )),
        service TEXT CHECK (service IN ('police', 'fire', 'medical')),
        trigger_device_id TEXT,
        started_at INTEGER NOT NULL,
        siren_state TEXT NOT NULL CHECK (siren_state IN ('none', 'sounding', 'silenced', 'timed_out', 'stopped')),
        dispatch_state TEXT NOT NULL CHECK (dispatch_state IN ('none', 'held', 'queued', 'cancelled')),
        dispatch_release_at INTEGER,
        cancelled_at INTEGER,
        ended_at INTEGER,
        details TEXT
      );
      CREATE INDEX idx_alarm_events_started_at ON alarm_events(started_at);

      ALTER TABLE sensor_devices ADD COLUMN alarm_kind TEXT CHECK (alarm_kind IN ('SMOKE', 'CO', 'FLOOD_FREEZE'));
      UPDATE sensor_devices SET alarm_kind = 'SMOKE' WHERE category = 'life-safety';
    `,
  },
  {
    // Ring spec phase 3b: enrolled sirens (SIREN_NODE_ID seeds the first) and a sensor's tamper state.
    id: '010_sirens_and_tamper',
    sql: `
      CREATE TABLE sirens (
        node_id INTEGER PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('BASE', 'DOME', 'OUTDOOR')),
        name TEXT NOT NULL,
        duration_sec INTEGER NOT NULL CHECK (duration_sec BETWEEN 60 AND 600),
        created_at INTEGER NOT NULL
      );

      ALTER TABLE sensor_devices ADD COLUMN tampered INTEGER NOT NULL DEFAULT 0 CHECK (tampered IN (0, 1));
    `,
  },
  {
    // Ring spec phase 4: the `installer` role (48 h access) and a duress code on the owner. SQLite cannot
    // widen a CHECK constraint, so `users` is rebuilt with the same columns plus `duress_hash`.
    id: '011_installer_role_and_duress_code',
    foreignKeysOff: true,
    sql: `
      CREATE TABLE users_new (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('administrator', 'member', 'guest', 'installer')),
        credential_hash TEXT NOT NULL,
        guest_expires_at INTEGER,
        guest_zone_id TEXT REFERENCES zones(id),
        failed_attempt_count INTEGER NOT NULL DEFAULT 0,
        locked_until INTEGER,
        created_at INTEGER NOT NULL,
        ha_person_id TEXT,
        ha_user_id TEXT,
        duress_hash TEXT
      );
      INSERT INTO users_new
        (id, name, role, credential_hash, guest_expires_at, guest_zone_id, failed_attempt_count, locked_until,
         created_at, ha_person_id, ha_user_id)
        SELECT id, name, role, credential_hash, guest_expires_at, guest_zone_id, failed_attempt_count, locked_until,
               created_at, ha_person_id, ha_user_id
        FROM users;
      DROP TABLE users;
      ALTER TABLE users_new RENAME TO users;
      CREATE UNIQUE INDEX idx_users_ha_person_id ON users(ha_person_id) WHERE ha_person_id IS NOT NULL;
    `,
  },
  {
    // Ring spec phase 4b: when a guest's code works at the keypad. No rows for a guest means unlimited access.
    id: '012_guest_schedules',
    sql: `
      CREATE TABLE guest_schedules (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        days TEXT NOT NULL,
        all_day INTEGER NOT NULL CHECK (all_day IN (0, 1)),
        start_time TEXT,
        end_time TEXT,
        time_zone TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX idx_guest_schedules_user_id ON guest_schedules(user_id);
    `,
  },
  {
    // Ring spec phase 5: the history log gains an actor and a device, and many more event kinds. SQLite cannot
    // drop the CHECK on `type`, so `security_events` is rebuilt (kinds are validated in code from now on).
    id: '013_history_fields',
    foreignKeysOff: true,
    sql: `
      CREATE TABLE security_events_new (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('user', 'home_assistant', 'system')),
        source_user_id TEXT REFERENCES users(id),
        related_zone_id TEXT REFERENCES zones(id),
        related_sensor_id TEXT REFERENCES sensor_devices(id),
        details TEXT,
        occurred_at INTEGER NOT NULL,
        actor TEXT,
        device_id TEXT,
        device_name TEXT
      );
      INSERT INTO security_events_new
        (id, type, source, source_user_id, related_zone_id, related_sensor_id, details, occurred_at,
         actor, device_id, device_name)
        SELECT e.id, e.type, e.source, e.source_user_id, e.related_zone_id, e.related_sensor_id, e.details,
               e.occurred_at,
               COALESCE(
                 (SELECT name FROM users WHERE id = e.source_user_id),
                 CASE e.source WHEN 'home_assistant' THEN 'Home Assistant' WHEN 'system' THEN 'System' END
               ),
               e.related_sensor_id,
               (SELECT name FROM sensor_devices WHERE id = e.related_sensor_id)
        FROM security_events e
        ORDER BY e.rowid;
      DROP TABLE security_events;
      ALTER TABLE security_events_new RENAME TO security_events;
      CREATE INDEX idx_security_events_occurred_at ON security_events(occurred_at);
      CREATE INDEX idx_security_events_device_id ON security_events(device_id);
    `,
  },
  {
    // Owner-defined schedules that arm or disarm the panel at a time of day (Ring spec, Arming).
    id: '014_mode_schedules',
    sql: `
      CREATE TABLE mode_schedules (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('disarmed', 'armed_home', 'armed_away')),
        time_of_day TEXT NOT NULL,
        days TEXT NOT NULL,
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
        time_zone TEXT,
        created_at INTEGER NOT NULL,
        last_run_at INTEGER
      );
    `,
  },
  {
    // Ring spec phase 6a: what each enrolled lock does with the alarm, and which lock slot holds which user's code.
    id: '015_lock_automation',
    sql: `
      CREATE TABLE lock_mode_settings (
        node_id INTEGER PRIMARY KEY,
        arm_on_lock_with_code INTEGER NOT NULL DEFAULT 0 CHECK (arm_on_lock_with_code IN (0, 1)),
        arm_on_one_touch INTEGER NOT NULL DEFAULT 0 CHECK (arm_on_one_touch IN (0, 1)),
        disarm_on_unlock INTEGER NOT NULL DEFAULT 0 CHECK (disarm_on_unlock IN (0, 1)),
        action_disarmed TEXT CHECK (action_disarmed IN ('lock', 'unlock')),
        action_armed_home TEXT CHECK (action_armed_home IN ('lock', 'unlock')),
        action_armed_away TEXT CHECK (action_armed_away IN ('lock', 'unlock'))
      );

      CREATE TABLE lock_code_slots (
        node_id INTEGER NOT NULL,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        slot INTEGER NOT NULL CHECK (slot BETWEEN 1 AND 255),
        status TEXT NOT NULL CHECK (status IN ('synced', 'failed')),
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (node_id, user_id),
        UNIQUE (node_id, slot)
      );
    `,
  },
  {
    // Ring spec phase 6b: a per-mode "chirps" switch (including DISARMED), a chirp tone per sensor and a keypad
    // volume. `mode_config` is rebuilt to allow a `disarmed` row (SQLite cannot widen a CHECK). Chirps start off,
    // so deploying this does not make the keypad start chiming on its own.
    id: '016_keypad_chirps',
    sql: `
      CREATE TABLE mode_config_new (
        mode TEXT PRIMARY KEY CHECK (mode IN ('disarmed', 'armed_home', 'armed_away')),
        entry_delay_sec INTEGER NOT NULL CHECK (entry_delay_sec BETWEEN 0 AND 180),
        exit_delay_sec INTEGER NOT NULL CHECK (exit_delay_sec BETWEEN 0 AND 180),
        chirps_enabled INTEGER NOT NULL DEFAULT 0 CHECK (chirps_enabled IN (0, 1))
      );
      INSERT INTO mode_config_new (mode, entry_delay_sec, exit_delay_sec, chirps_enabled)
        SELECT mode, entry_delay_sec, exit_delay_sec, 0 FROM mode_config;
      DROP TABLE mode_config;
      ALTER TABLE mode_config_new RENAME TO mode_config;
      INSERT OR IGNORE INTO mode_config (mode, entry_delay_sec, exit_delay_sec, chirps_enabled) VALUES ('disarmed', 0, 0, 0);

      ALTER TABLE sensor_devices ADD COLUMN chirp_tone TEXT;
      UPDATE sensor_devices SET chirp_tone = 'double_beep' WHERE category = 'intrusion';

      ALTER TABLE keypad_settings ADD COLUMN volume INTEGER CHECK (volume BETWEEN 0 AND 99);
    `,
  },
  {
    // One entry per sensor (supported devices only; the allowlist is enforced at assignment, so rows that
    // predate it are kept). Chime on/off is separate from the chime sound so muting does not forget the sound;
    // a sensor whose tone was 'none' becomes chime off. The kind is back-filled from the placement.
    id: '017_per_sensor_entry_settings',
    sql: `
      ALTER TABLE sensor_devices ADD COLUMN chime_enabled INTEGER NOT NULL DEFAULT 0 CHECK (chime_enabled IN (0, 1));
      ALTER TABLE sensor_devices ADD COLUMN sensor_kind TEXT NOT NULL DEFAULT 'door' CHECK (sensor_kind IN ('door', 'window', 'interior'));
      ALTER TABLE sensor_devices ADD COLUMN entryway TEXT;
      ALTER TABLE sensor_devices ADD COLUMN is_interior INTEGER NOT NULL DEFAULT 0 CHECK (is_interior IN (0, 1));
      ALTER TABLE sensor_devices ADD COLUMN quick_entry_supported INTEGER NOT NULL DEFAULT 0 CHECK (quick_entry_supported IN (0, 1));
      UPDATE sensor_devices SET chime_enabled = 1 WHERE category = 'intrusion' AND chirp_tone IS NOT NULL AND chirp_tone <> 'none';
      UPDATE sensor_devices SET sensor_kind = 'window' WHERE placement IN ('WINDOW', 'GLASS_BREAK');
      UPDATE sensor_devices SET sensor_kind = 'interior', is_interior = 1
        WHERE category = 'life-safety' OR placement IN ('ROOM', 'ENTRYWAY');
    `,
  },
  {
    // The field was first named for quick *entry*; the feature is quick exit (press the sensor's button, then
    // open its door within a few seconds without tripping the alarm). Values carry over; the API keeps the old name as an alias.
    id: '018_quick_exit',
    sql: `
      ALTER TABLE sensor_devices RENAME COLUMN quick_entry_supported TO quick_exit_enabled;
    `,
  },
  {
    // A rejected keypad code (unknown, locked or expired) is recorded as a `keypad_code_rejected` event, one per
    // keypad node per 60-second window. The window's first attempt creates the row and later ones raise
    // `attempt_count`. The entered code is never stored, and neither is why it was rejected (see EventRepository).
    id: '019_keypad_code_rejected',
    sql: `
      ALTER TABLE security_events ADD COLUMN keypad_node_id INTEGER;
      ALTER TABLE security_events ADD COLUMN attempt_count INTEGER CHECK (attempt_count IS NULL OR attempt_count >= 1);
      ALTER TABLE security_events ADD COLUMN last_attempt_at INTEGER;
      CREATE INDEX idx_security_events_keypad_node ON security_events(keypad_node_id, occurred_at)
        WHERE keypad_node_id IS NOT NULL;
    `,
  },
];

function ensureMigrationsTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id TEXT PRIMARY KEY,
      applied_at INTEGER NOT NULL
    )
  `);
}

/** Applies any migrations from MIGRATIONS not yet recorded in schema_migrations. Idempotent. */
export function runMigrations(db: Database.Database): void {
  ensureMigrationsTable(db);

  const appliedIds = new Set(
    (db.prepare('SELECT id FROM schema_migrations').all() as { id: string }[]).map((row) => row.id),
  );
  const pending = MIGRATIONS.filter((migration) => !appliedIds.has(migration.id));
  if (pending.length === 0) {
    return;
  }

  const recordMigration = db.prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)');
  for (const migration of pending) {
    const apply = db.transaction(() => {
      db.exec(migration.sql);
      recordMigration.run(migration.id, Date.now());
    });
    if (!migration.foreignKeysOff) {
      apply();
      continue;
    }
    // PRAGMA foreign_keys is a no-op inside a transaction, so it is switched around the migration's own.
    const wasOn = db.pragma('foreign_keys', { simple: true }) === 1;
    db.pragma('foreign_keys = OFF');
    try {
      apply();
      const violations = db.pragma('foreign_key_check') as unknown[];
      if (violations.length > 0) {
        throw new Error(`migration ${migration.id} left ${String(violations.length)} foreign key violation(s)`);
      }
    } finally {
      if (wasOn) {
        db.pragma('foreign_keys = ON');
      }
    }
  }
}

/**
 * Opens a database at `dbPath` and runs any pending migrations before returning it —
 * this is the "wire schema creation to run on startup" hook: callers (the startup
 * bootstrap wired in later tasks, or a repository/test) just call this with
 * config.dbPath and get a ready, up-to-date database back.
 */
export function createDatabase(dbPath: string): Database.Database {
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}
