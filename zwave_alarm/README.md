# Zwave Alarm

A self-hosted Z-Wave alarm panel: zones and sensors, keypads, Schlage locks and a siren, with arm/disarm
modes, entry and exit delays, user codes and a security event history. It owns your Z-Wave USB controller
and also serves it to Home Assistant's built-in **Z-Wave JS** integration.

- **Dashboard** in the Home Assistant sidebar (ingress), protected by Home Assistant's login and the panel's own codes.
- **Home Assistant integration** (`zwave_alarm`, a separate custom component) for the alarm panel, zone sensors and security events.
- **No extra privileges.** The app runs with a custom AppArmor profile, ingress, and no host network, privileged capabilities or Supervisor API role.

See the **Documentation** tab for setup, the options, and how to move from a Docker Compose install.
