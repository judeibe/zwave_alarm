# Zwave Alarm

## Install

1. In Home Assistant open **Settings → Apps → Install app**, then the menu at the top right → **Repositories**, and add
   `https://github.com/judeibe/zwave_alarm`.
2. Install **Zwave Alarm**, open its **Configuration** tab and choose your Z-Wave controller under **Z-Wave controller**.
   Pick the `/dev/serial/by-id/…` entry, which stays the same across reboots.
3. If your devices were already included on this controller, enter the same network keys (below). Without them the
   devices cannot talk to the controller.
4. Start the app and turn on **Show in sidebar**. The **Alarm** panel opens the dashboard. The first account you create
   there becomes the administrator.

The official **Z-Wave JS** app cannot run at the same time: only one program may own the controller.

## Options

| Option | Default | What it does |
| --- | --- | --- |
| `serial_port` | none, required | The controller's serial device. |
| `log_level` | `info` | `debug`, `info`, `warn` or `error`. `debug` logs every Z-Wave value change. |
| `quick_exit_on_heartbeat` | off | Starts a sensor's quick-exit window on its System/Heartbeat notification (the button press). |
| `zwave_soft_reset` | on | Turn off if the controller stops answering after the start-up reset (`ZW0100`). |
| `require_api_auth` | on | The REST and WebSocket API need a Home Assistant link token. See below. |
| `s0_legacy_key`, `s2_unauthenticated_key`, `s2_authenticated_key`, `s2_access_control_key` | empty | Z-Wave network keys, 32 hexadecimal characters each. |
| `lr_s2_authenticated_key`, `lr_s2_access_control_key` | empty | The same for Z-Wave Long Range. |

Exit and entry delays, the siren and keypad behaviour are settings in the dashboard, not options.

The network keys are secrets: they are hidden in the form and kept in the app's private data, which is part of its backups.
Keep a copy somewhere safe. Losing them means re-including every device.

## Connect the Home Assistant integration

The **Zwave Alarm** integration (`custom_components/zwave_alarm`) talks to this app's API on port 3000.

- **Host.** Home Assistant reaches the app on its internal network, so no host port is needed. Copy the hostname from the
  app's **Info** page. It looks like `<8 hex characters>-zwave-alarm`; for this repository URL it is `ef5d7d70-zwave-alarm`.
  The prefix is derived from the repository URL, so it differs if you added the repository under another URL.
- **Port.** `3000`.
- **Token.** With `require_api_auth` on, create one in the dashboard: **Home Assistant link → Create link**, and paste it
  into the integration. It is shown once. Revoke a link there to cut that Home Assistant off.

Turning `require_api_auth` off lets anyone who can reach port 3000 act as an administrator, with no token. Only do that on a
network you trust.

## Z-Wave JS integration (port 3001)

Home Assistant's built-in **Z-Wave JS** integration can use this app as its server: add the integration, choose
**Configure your own Z-Wave JS server** and use `ws://<hostname from the Info page>:3001`.

The Z-Wave JS server protocol has **no authentication** and can operate every device, locks included. The app therefore
does not publish it on the host by default. Enable `3001/tcp` under **Network** only if something outside Home Assistant
must reach it, and only on a trusted network.

## Port 3000 on the host

Off by default. Enable `3000/tcp` under **Network** only for a client outside Home Assistant (a script, the
`zwave-alarm-client` library). It needs a link token like any other client.

## Security

The app asks for as little as possible, which is what gives it the top security rating (8):

- the dashboard is served through **ingress**, so it is only reachable after logging in to Home Assistant, and the app
  accepts those connections only from the Supervisor (`172.30.32.2`);
- a **custom AppArmor profile** confines the process to its own files, the controller's serial device and the network;
- no host network, no privileged capabilities, no Docker or Supervisor API access, no Home Assistant API access;
- the only device it uses is the serial controller you choose.

Alarm codes are the panel's own (they are not Home Assistant accounts), so the dashboard asks for a code even after Home
Assistant has logged you in.

## Data and backups

Everything the app keeps is in its private `/data`: the database (`alarm.db`), the Z-Wave network cache (`cache/`) and the
session secret. Backups are **cold**: the app is stopped while Home Assistant backs it up, so the database is consistent.
Restoring a backup restores all of it.

## Move from Docker Compose

1. Install the app (above) and set the controller and the **same network keys** as in your `.env`, but do not start it yet.
2. Stop the Compose container: the controller can only have one owner, and a clean stop writes the database's log into
   the file. `docker compose stop zwave-alarm`.
3. Copy `alarm.db` from the `zwave-alarm-data` volume to `/share/zwave_alarm/alarm.db` on Home Assistant (Samba or the
   SSH app; `/share` is the *share* folder). Copy only `alarm.db`, after the stop.
4. Start the app. On its first start it copies the file into `/data` and renames the original to `alarm.db.imported`.
   If a database already exists the import is skipped and the log says so.
5. Users, codes, zones, schedules and Home Assistant link tokens come across. Sessions do not: everyone logs in again.
   Z-Wave JS rebuilds its network cache on first start, so expect a re-interview of every node (a few minutes on a
   populated network).
6. Point the integrations at the app's hostname (above) and add the link token. Keep the Compose files until you are happy;
   do not start both containers against the same controller.

The Z-Wave network cache used to live inside the container and was lost whenever it was recreated. In the app it is kept
in `/data/cache`, so updates no longer trigger a re-interview.

## Troubleshooting

- **The app stops straight after start.** Open the **Log** tab. A missing or invalid `serial_port` or network key is
  reported by name; the key itself is never printed.
- **"file is not a database" after moving from Docker Compose.** The file in `/share/zwave_alarm/` was not a complete SQLite database (copied while the old container was still running, or only part of it). Stop the app, remove `alarm.db` and its `-wal`/`-shm` files from the app's data (restore from a backup, or reinstall to start clean), copy the file again after a clean stop of the old container, and rename it back from `alarm.db.imported` if needed.
- **"Serial API did not respond after soft-reset (ZW0100)".** Turn off `zwave_soft_reset`.
- **The dashboard login rejects a correct code.** Failed logins are limited to five a minute; wait and retry. A user locked
  out by too many wrong disarm codes is released after the lockout period set in the dashboard.
