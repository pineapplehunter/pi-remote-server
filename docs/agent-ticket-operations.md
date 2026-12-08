# SSH tickets for Pi Remote

Enroll the **host**, not individual sessions. Each configured Pi process (including a subagent) gets its own key, ticket, and connection. Browser monitoring and Authelia login are unchanged.

## Server

Set `PI_REMOTE_DB` to a file on a persistent volume owned by the gateway, `PI_REMOTE_TICKET_SOCKET` to the private agent socket, and `PUBLIC_ORIGIN` to the exact browser origin. Keep the browser listener private behind Authelia, including `/admin/hosts`: browser access grants host-management access. Back up the enrollment DB using SQLite's backup facilities or stop the gateway before copying it.

Compose stores `hosts.sqlite` in `./data/` beside the standalone Compose file, or `./pi-remote-server/data/` in the Linode stack. Restrict access to the gateway operator. An empty directory starts a fresh enrollment database.

Point the Caddy agent route only at `ticket.sock`. Verify the listener rejects unauthenticated upgrades before exposing the route.

## Enrollment database migrations

Before upgrading, take a consistent backup of `PI_REMOTE_DB`. For example, in a private backup directory with a new destination filename:

```sh
(umask 077; sqlite3 -readonly "$PI_REMOTE_DB" ".backup 'hosts-before-upgrade.sqlite'")
```

At startup the gateway checks applied migrations, then runs pending files under one SQLite write transaction. For an existing untracked database, `0001_auth_store.sql` and `0002_unique_enabled_host_names.sql` use `IF NOT EXISTS`: they create missing tables/indexes and leave existing rows intact. Duplicate enabled host names prevent creation of the unique index. Startup fails and the transaction rolls back, including new history entries; the gateway never picks or deletes an enrollment. To identify conflicts on a backup without exposing keys, run `SELECT name, count(*) FROM hosts WHERE enabled=1 GROUP BY name HAVING count(*) > 1;`.

Inspect applied files, SHA-256 checksums and UTC application times without reading credential tables:

```sh
sqlite3 -readonly "$PI_REMOTE_DB" 'SELECT version, filename, checksum, applied_at FROM schema_migrations ORDER BY version;'
```

To add a migration, commit a new `migrations/NNNN_short_description.sql` with a unique four-digit version higher than all previous versions and a lowercase snake_case description (e.g. `0003_add_host_label.sql`). Write only forward SQL that runs inside a transaction; do not include `BEGIN` or `COMMIT`. Rebuild the gateway to embed it. Never edit, rename, delete or insert before an applied migration: startup requires the recorded history to match the binary, including file bytes. There is no reset or automatic downgrade; use a compatible build or restore the pre-upgrade backup with the gateway stopped.

## Host and workers

1. On the host, run `ssh-add -L` and choose an already-loaded Ed25519 public key. If needed, load your existing key with `ssh-add ~/.ssh/id_ed25519`. No new key is required.
2. In **Trusted hosts**, enroll that public key under a unique name such as `build-laptop`. An existing enrollment works if its key is loaded. Names are case-sensitive. The gateway refuses to open an enrollment database containing duplicate enabled names; it never chooses a key on your behalf.
3. Run `pi-remote-setup` on the host. Confirm the enrollment name and the `wss://…/agent/ws` address; Enter keeps each displayed default. For manual configuration, set `~/.config/pi-remote/host.json` to `{"host_name":"build-laptop"}`. The default origin is `https://pi-agent.s.ihavenojob.work`; add `"origin":"https://agents.example.org"` only for another gateway. From the host shell with the correct SSH agent, run `systemctl --user import-environment SSH_AUTH_SOCK` before restarting the service (repeat if the socket changes). Keep this socket out of worker environments.
4. Restart the updated host broker and launch Pi with the matching wrapper and extension. The agent discovers its WebSocket URL automatically (`pi-remote-request-ticket --ws-url`); use `/remote-status` to check it. With the extension enabled, launch a `pi-subagent`: parent and worker should appear as distinct registrations. The worker gets only the ticket and URL-discovery D-Bus methods, never the host key or its SSH agent.
5. To retire a host, disable its enrollment or select **Delete host → Confirm deletion** to permanently remove it. Re-enroll with a fresh key if the private key is lost. Check that active registrations disappear and reconnects from the disabled host are rejected.

## Wire contract

Use strict TLS hostname verification for HTTPS/WSS. Requests and responses below are JSON; reject redirects. `agent_key` is canonical `ssh-ed25519 BASE64` with no comment. Challenges and tickets are opaque, random 32-byte values encoded as unpadded base64url. SSH signatures are armored OpenSSH SSHSIG text, not SSH login attempts.

1. The agent creates an ephemeral key pair; only the public key goes to the helper. The helper POSTs `{host_name,agent_key}` to `/agent/challenge` and receives `{host_id,challenge,fingerprint}`. It matches the OpenSSH SHA-256 fingerprint to one of its local SSH agent’s loaded Ed25519 keys. If the key is unavailable, no ticket is issued.
2. In namespace `pi-remote-host-v1`, the host signs the UTF-8 bytes `pi-remote-host-v1\nHOST_ID\nAGENT_KEY\nCHALLENGE\n` (LFs, including the final LF). It POSTs `{host_id,agent_key,challenge,signature}` to `/agent/ticket`. A valid proof consumes the challenge and returns `{ticket}`. The helper passes only the ticket to the agent.
3. The agent upgrades `/agent/ws` with `Authorization: Bearer TICKET`. The pending socket receives `{type:"auth.challenge",challenge}`. In namespace `pi-remote-agent-v1`, sign `pi-remote-agent-v1\nCHALLENGE\n` and send `{type:"auth.proof",signature}`. Wait for `{type:"auth.ok"}` before registration.
4. Expiry (60 seconds) applies at redemption, not to the established socket. Failed agent proofs must not consume the ticket. A reconnect gets a fresh key and ticket. No JWT signing secret or certificate chain is required.
