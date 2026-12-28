# Changelog

All notable changes to the Home Assistant app are listed here, newest first. Release notes for every
version are also on the [GitHub releases page](https://github.com/judeibe/zwave_alarm/releases).

## [Unreleased]

### Added

- First packaging as a Home Assistant app: dashboard through ingress, a custom AppArmor profile, options for the
  controller and network keys, cold backups, and a one-shot import of the database from a Docker Compose install.

### Changed

- In the app, the API requires a Home Assistant link token by default (`require_api_auth`). Docker Compose installs
  keep their current default.
