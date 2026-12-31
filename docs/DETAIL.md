# DSH Safe Mode

Safe Mode is a host-side watchdog for DeepSeek Harness plugins. It listens to the Cordis logger and fiber status events, watches for failed plugin startups and fatal plugin errors, then isolates and repairs the offending plugin without taking down the rest of the app.

## What happens when a plugin fails

1. **Observe** - a fatal error log or a `FAILED` fiber is matched to its loader entry. Transient network errors are ignored by default.
2. **Isolate** - Safe Mode enters safe mode and disables the plugin through the Plugin Manager, which persists the change in the profile patch. Core `@deepseek-ai/*` entries are skipped unless `monitorOfficial` is enabled.
3. **Diagnose** - the error is classified (`config`, `import`, `syntax`, `code`, `conflict`, `transient`, `unknown`) and recent error logs are captured.
4. **Repair** - for configuration errors the plugin configuration is reset to its inherited defaults via the Config Editor; then the plugin is enabled again. Other failures are retried with backoff (up to `maxAttempts`).
5. **Verify** - each restart gets a quiet verification window (`verifyMs`). A failed fiber, an import failure or another fatal error aborts the attempt immediately.
6. **Quarantine** - if all attempts fail, the plugin stays disabled, enters a cooldown (`cooldownMs`) and a Markdown incident report is written under the Safe Mode state directory.
7. **Recover** - a successful plugin is marked `resolved`, safe mode ends when no incident is active, and a later failure starts a new repair round. `safe_mode_retry` lets an agent retry a quarantined plugin after fixing it.

## State and reports

- State: `<stateDir>/state.json` (default `<profile dir>/safe-mode`).
- Reports: `<stateDir>/reports/<entry-id>.md` for quarantined or blocked incidents.
- The state file stores `safeMode`, per-entry incidents, captured errors, actions and repair attempts.

## Tools

- `safe_mode_status` - current safe-mode flag and incident summary.
- `safe_mode_scan` - force a scan of loader fibers and recent error logs.
- `safe_mode_retry` (`plugin`: entry id or package name) - clear quarantine and run a new repair round.

## Safety notes

- Safe Mode never touches core `@deepseek-ai/*` entries by default, never edits profile files directly and never reinstalls or upgrades packages automatically.
- Protected plugins that the Plugin Manager refuses to disable are reported as `blocked` instead of being forced.
- Import failures are detected from the loader error logs because a failed dynamic import leaves no fiber.
- When plugin code is changed on disk, restart DSH (or reload via the Plugin Manager) before retrying if the module cache prevents the new build from loading.

## Configuration

All fields are optional and can be placed under the plugin row `config` in the profile patch.

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Master switch for the watchdog. |
| `monitorOfficial` | `false` | Also monitor `@deepseek-ai/*` plugins. |
| `include` / `exclude` | `[]` | Package-name or entry-id patterns (`*` wildcard) to allow or skip. |
| `stateDir` | `<profile>/safe-mode` | Where state and reports are stored. |
| `maxAttempts` | `2` | Repair attempts per failure round. |
| `backoffMs` | `[1000, 3000]` | Delay before each attempt. |
| `verifyMs` | `2500` | Observation window after re-enabling. |
| `cooldownMs` | `300000` | Quarantine period before automatic retry is allowed again. |
| `debounceMs` | `300` | Delay to coalesce error bursts. |
| `scanIntervalMs` | `15000` | Periodic health scan interval (`0` disables). |
| `initialScanDelayMs` | `1500` | Delay before the first scan after startup. |
| `ignoreTransientErrors` | `true` | Ignore network/timeout logs while the plugin is still alive. |
| `errorThreshold` | `1` | Fatal runtime log count within `errorWindowMs` needed to trigger safe mode. |
| `maxLogEntries` | `50` | Captured error log lines kept per incident. |
