# Project operating notes

## Timecode production deployment

- Production is deployed to the VPS at `timecode-calls.ru`; do not use Render for this project.
- Keep SSH host identity and SSH user authentication separate. Before changing trust settings, inspect the verbose SSH result: `Server host key` is the server identity; `Offering public key` identifies the client key. Never disable strict host-key checking or replace `known_hosts` based on a connection failure.
- The deployment key is `~/.ssh/timecode_server`. A per-host SSH config selects it for `timecode-calls.ru` as user `root`, with `IdentitiesOnly=yes` and `StrictHostKeyChecking=yes`; verify with `ssh -G timecode-calls.ru` before connecting.
- If the host key is reported as known and matching, but the server rejects the offered public key, stop diagnosing a host-key mismatch. Check that the exact public key is authorized for the requested SSH username through the trusted VPS console.
- As of 2026-12-10, the server key `SHA256:H9uIhjFIh6OjlZJTWyWhQl4Tst/Bl1WwkQNpgO425/I` matched `known_hosts`. The client key `SHA256:LBZVreTRI9GTjXhUre6G32gIjUFfrHm487/+4xD3nwM` is accepted for user `root`; user `dimas` was rejected. The root login was read-only verified before deployment.
- The owner refund-review request (`0d35da0`) is deployed. Production migration 25→26 passed, the database reports `integrity=ok`, the `timecode` service is active, and `/app/app.js` contains the owner form and admin queue. The service now loads SMTP configuration from `/opt/timecode/engine/.env` via `EnvironmentFile`.
