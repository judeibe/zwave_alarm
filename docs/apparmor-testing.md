# Testing and changing the AppArmor profile

`zwave_alarm/apparmor.txt` is what gives the Home Assistant app its +1 security rating (5 base + 2 ingress + 1 AppArmor
= 8). It only counts once the profile is **loaded**, and a profile that is too strict stops the alarm panel working, so
every change is exercised on a test Home Assistant OS instance before it is released.

> Never test against the production Home Assistant, the live alarm panel or the real Z-Wave stick. Use a throw-away
> Home Assistant OS VM. A VM has no controller, so the serial rules are verified separately (see the end).

## 1. Check the syntax (also runs in CI)

On a Linux machine with the AppArmor tools (`apt install apparmor`):

```sh
sudo apparmor_parser -QK zwave_alarm/apparmor.txt   # -Q: do not load into the kernel, -K: no cache; silence means valid
```

CI runs the same command in the `AppArmor profile syntax` job. A profile that does not parse makes the install fail or the
rating show 7 instead of 8.

## 1b. Run the image under the profile on any Linux Docker host (no Home Assistant needed)

Running the image with `docker run` uses Docker's default profile, which allows far more, so a local smoke test proves
nothing about this profile (this is how a profile that denied the image's own entrypoint once reached users). On a Linux
machine with AppArmor and Docker (a plain Ubuntu host works; so does the Colima or Lima VM on macOS, via `colima ssh`):

```sh
# Load it the way the Supervisor does: the profile is renamed to the app id. Add `,complain` to the flags first to learn
# what is missing instead of enforcing.
sed 's/^profile zwave_alarm /profile ef5d7d70_zwave_alarm /' zwave_alarm/apparmor.txt | sudo tee /tmp/ef5d7d70_zwave_alarm >/dev/null
sudo apparmor_parser -r -W /tmp/ef5d7d70_zwave_alarm

# An options volume like the Supervisor's /data, then run with --init (the app keeps `init: true`) and the profile.
docker volume create za-data
docker run --rm -v za-data:/data --entrypoint sh zwave-alarm \
  -c 'printf "{\"serial_port\":\"/dev/ttyACM0\",\"log_level\":\"info\",\"zwave_soft_reset\":true,\"require_api_auth\":true,\"quick_exit_on_heartbeat\":false}" > /data/options.json'
sudo dmesg -C
docker run -d --name za --init --security-opt apparmor=ef5d7d70_zwave_alarm -v za-data:/data \
  -e HTTP_PORT=3000 -e ZWAVE_SERVER_PORT=3001 -e INGRESS_PORT=8099 -e DB_PATH=/data/alarm.db -e ZWAVE_CACHE_DIR=/data/cache \
  -p 127.0.0.1:3000:3000 zwave-alarm
curl -s localhost:3000/healthz                     # {"status":"ok"}; a profile that cannot exec the image fails before this
docker exec za node -e "fetch('https://example.com').then(r => console.log(r.status))"   # DNS and TLS rules
docker stop za                                     # exit code 0
sudo dmesg | grep 'apparmor=' | grep ef5d7d70_zwave_alarm   # nothing in enforce mode; ALLOWED lines in complain mode
```

`[FATAL tini (7)] exec docker-entrypoint.sh failed: Permission denied` means the profile does not allow the image's
entrypoint to execute. A path in a log line is the resolved path (`/proc/self/stat` is logged as `/proc/7/stat`, and
`/bin/dash` as `/usr/bin/dash`), so write rules for the resolved one. `tests/unit/apparmor-exec.test.ts` checks the
exec part of this on every build; it cannot replace the run above.

## 2. Install the app as a local app in complain mode

In `complain` mode AppArmor allows everything and writes what it would have denied to the audit log.

1. On the test instance, copy the `zwave_alarm/` folder to the `local_apps` share (Samba or the SSH app), so it appears
   under **Local apps** in the store. Its id is `local_zwave_alarm` and its hostname `local-zwave-alarm`.
2. In the copy of `apparmor.txt` add `complain` to the flags:
   `profile zwave_alarm flags=(attach_disconnected,mediate_deleted,complain) {`
3. Make the image available, either way:
   - **Pushed image (simplest).** On any machine with Docker and a GitHub token with `write:packages`:
     `docker buildx build --platform linux/amd64 -t ghcr.io/judeibe/zwave_alarm:3.11.0-rc.1 --push .`
     Set `version: "3.11.0-rc.1"` in the copy of `config.yaml` (the Supervisor pulls the tag equal to `version`).
     The package must be public, or the instance logged in to ghcr.io.
   - **Build on the host.** Copy the repository's `Dockerfile`, `package*.json`, `tsconfig.json` and `src/` into the
     app folder and comment out `image:` in `config.yaml`. The Supervisor then builds it on the device.
4. Install it, set `serial_port` (any value the form allows; a VM may offer none: see the end) and start it.
   After any later edit of `apparmor.txt`, rebuild or reinstall the app so the Supervisor reloads the profile.

## 3. Exercise every feature

The point is to make node touch every file and socket it ever will. At least:

- first start, and a start with no controller (the driver retries; the dashboard must still work);
- the dashboard through the sidebar panel: first-run administrator, login, arm and disarm, the live WebSocket;
- create a Home Assistant link, connect the integration to `local-zwave-alarm:3000` with the token;
- stop, start and restart the app; update it (a new `version`);
- a cold backup, then restore it;
- the database import: put an `alarm.db` in `/share/zwave_alarm/` before the first start;
- an outgoing HTTPS request (the Z-Wave JS device configuration lookup runs in the background; wait a few minutes).

## 4. Read what complain mode recorded

In the host shell of the test instance (Home Assistant OS developer SSH, port 22222):

```sh
journalctl _TRANSPORT="audit" -g 'apparmor="ALLOWED"' | grep zwave_alarm
```

Each line names the `operation`, the `name` (path) or `family`/`sock_type` (network) and the `requested_mask`. Anything
that is not already in the profile and is a legitimate need becomes a rule, as narrow as it can be. Anything unexpected
(a path the app has no business touching) is a finding, not a rule.

## 5. Enforce, and prove nothing is denied

1. Remove `complain` from the flags, rebuild or reinstall, and repeat step 3.
2. `journalctl _TRANSPORT="audit" -g 'apparmor="DENIED"' | grep zwave_alarm` must print nothing.
3. On the app's page the **Security rating** must read **8**. (The store shows 7 before install because the AppArmor
   bonus only counts once the profile is loaded.) `ha apps info local_zwave_alarm` shows the same value.

## What a VM cannot test

The serial rules (`/dev/ttyACM*`, `/dev/ttyUSB*`, `/dev/serial/**`, and the lock `k`) need a real controller. They are
checked when the app is first run against the real stick: start it with `complain` still in the flags, confirm the driver
becomes ready and the audit log shows only paths already in the profile, then enforce. Do this only with the owner's
agreement, never as part of automated testing.

## Keep the rating at 8

Do not add `host_network`, any `privileged` capability, a `hassio_role`, `host_pid`, `host_uts`, `docker_api`,
`full_access` or `apparmor: false` to `config.yaml`: each lowers the rating (and the last two set it to 1). While
debugging the profile, add rules to `apparmor.txt` instead of widening the app's privileges.
