# Specification — Yet Another Home Lab Manager

> Last updated: 2026-10-02

## Overview

Yet Another Home Lab Manager (YAHLM) is a single-operator web application for managing a Proxmox-based homelab: two PVE nodes (one offsite, reached over WireGuard/Tailscale) plus a separate PBS host, running a mix of Debian, RHEL, and other Linux guests. It provides inventory, monitoring, scheduled updates with post-update verification and email reports, PBS backup oversight with automated restore testing, and cross-node container migration. Security and auditing are core: passkey-only auth, secrets encrypted at rest, and an audit trail on every action. It is ansible-like but deliberately narrower in scope; host access is SSH now, with a lightweight agent as a possible later addition.

## Milestone 1 — Foundation

### Features

#### Feature: Passkey authentication
**Description:** Single operator registers a passkey (WebAuthn) and logs in/out. No password flow. RP_ID and ORIGIN are env-configured to match the reverse-proxy hostname.
**Acceptance Criteria:**
- [ ] Operator can register a passkey through the HTTPS proxy
- [ ] Operator can log in and log out; unauthenticated requests to protected routes are rejected
- [ ] WebAuthn RP ID/origin mismatch fails loudly with a clear error, not a silent browser failure

#### Feature: Audit log
**Description:** Append-only record of every mutating action and every external call (PVE/PBS API, SSH): actor, action, target, timestamp, result (incl. error text on failure).
**Acceptance Criteria:**
- [ ] Every mutating API route writes an audit entry
- [ ] Failed external calls produce entries including the error
- [ ] Entries are viewable in the UI, newest first

#### Feature: Encrypted secrets store
**Description:** API tokens, SSH private key, and SMTP password are AES-GCM encrypted at rest with an env-supplied MASTER_KEY.
**Acceptance Criteria:**
- [ ] Secrets in the database are ciphertext (verifiable by inspecting rows)
- [ ] App refuses to start in production without MASTER_KEY
- [ ] MASTER_KEY backup requirement documented (README/.env.example)

#### Feature: PVE/PBS node registration + connection test
**Description:** Register Proxmox VE and Proxmox Backup Server nodes by URL + API token (secret encrypted at rest). "Test connection" verifies auth and required privileges; TLS uses TOFU fingerprint pinning.
**Acceptance Criteria:**
- [x] Node can be added, edited, removed (token secret redacted from API responses and audit params)
- [x] Test connection reports success/failure with the underlying error; TOFU pins cert fingerprint on first connect, mismatch hard-fails, unpin endpoint re-trusts
- [x] 401 (bad token) and 403 (insufficient privileges) surface distinctly, with a privilege hint (PVEAuditor / Datastore.Audit)

#### Feature: Inventory sync
**Description:** On demand (and later on a schedule), pull VMs, LXCs, and storage from PVE nodes; backup jobs (vzdump, PVE-side) and PBS datastore summaries. Display in the UI.
**Acceptance Criteria:**
- [x] Inventory lists guests with node, type, VMID, name, status
- [x] PVE backup jobs summarized (count, enabled); PBS datastores with snapshot counts and latest backup time
- [x] Sync failures are per-node (one bad node doesn't blank the rest) and audited

#### Feature: Guest host registration + SSH executor
**Description:** Tool generates a master SSH keypair (private key stored encrypted) and emits a bootstrap script the operator runs once per host to install the public key. The SSH executor runs steps on registered hosts under the step contract (docs/ARCHITECTURE.md §Design Principles).
**Acceptance Criteria:**
- [x] Keypair generated once; public key installable via per-host bootstrap script (idempotent, sh-compatible)
- [x] Fixed `health.check` probe runs on a registered host; combined tagged output stream and exit code returned and audited (no raw exec endpoint — principle 9)
- [x] sh-compatible only; no distro-specific assumptions (Debian/RHEL/busybox)

#### Feature: Deployable app shell
**Description:** React SPA served by the Fastify server; Docker Compose stack (app + Postgres) with automatic Prisma migrations; plain HTTP behind the operator's existing reverse proxy/CA.
**Acceptance Criteria:**
- [ ] `docker compose up -d --build` starts the stack; migrations apply automatically
- [ ] SPA loads through the proxy and can complete passkey login
- [ ] CI green: vitest, biome check, prisma validate, production build

---

## Milestone 2 — Monitoring

#### Feature: Notifications on state change (M2.3)
**Description:** One notification per status transition — ping targets DOWN (after alertAfter) and UP recovery, node liveness DOWN/UP. Channels: email via env-configured SMTP relay and DB-backed webhooks (editable without container restart). Per-target channel pick; node transitions go to all enabled channels.
**Acceptance Criteria:**
- [x] Target DOWN sends one alert (after alertAfter threshold), UP sends one recovery — exactly once per transition
- [x] Node liveness DOWN/UP transitions notify via all enabled channels
- [x] Webhooks managed in the Alerts UI (add/edit/remove/enable/test); SMTP creds in env, email channel toggled in UI
- [x] Per-target: notify on/off (default off), email checkbox, webhook multi-select
- [x] Send failures are audited (notify.fail) and never affect check results or crash the scheduler
- [x] No channel configured/enabled → zero sends (fail-safe default)
- [x] Every send is audit-logged; tests green (SMTP via mock transport, webhook via local HTTP capture)

---

## Milestone 3 — Updates

#### Feature: Update scheduling (M3.1)
**Description:** Operator defines update schedules (weekly day(s) + time) scoped to registered hosts — including PVE/PBS nodes registered as SSH hosts for this purpose. A scheduler triggers jobs automatically; manual run-now is available behind a pre-flight summary. Jobs run as background jobs with live status, per-step audit, and per-host failure isolation. Covers OS updates (apt/dnf auto-detected) and Docker container updates (compose projects). Reboot orchestration (M3.2), post-update verification (M3.3), and email reports (M3.4) build on this job engine.
**Acceptance Criteria:**
- [x] Schedule CRUD: weekly day(s)-of-week + time, host scope multi-select, separate toggles for OS updates and container updates, enabled flag
- [x] Scheduler auto-triggers jobs at the scheduled time; manual "run now" gated by a pre-flight summary (what will happen, on which targets — UI.md §5)
- [x] `os.update` auto-detects package manager (apt/dnf), applies updates, returns combined tagged output; failure on one host does not stop the job
- [x] `container.update` updates Docker Compose projects on scoped hosts; standalone containers are listed but untouched
- [x] Job engine: persistent Job/JobStep records, job-center UI per UI.md §5, live status via SSE (poll fallback), toast on completion/failure
- [x] Reboot-pending is surfaced per host in job results (reboot-required flag / needs-restarting) — reboot itself is M3.2
- [x] `self` flag on Host marks the host that runs the app; UI warns that its reboot is deferred to M3.2 (resolves the self-host open question by design: works either way)
- [x] Every job and step is audited via the existing step contract
- [x] Tests green (steps via mocked executor, scheduler trigger, API)

#### Feature: Reboot orchestration (M3.2)
**Description:** Hosts that finish an update with rebootPending get rebooted in a controlled roll: one at a time, in per-host boot order (dependency ordering — hosts that must come up first get a lower order), each verified back up (SSH reachable + health.check) before the next host reboots. Triggered automatically after update jobs when the schedule opts in, or manually per host. The self host is never auto-rebooted and manual reboot of it is refused — rebooting the app's own host mid-job would kill the orchestrator.
**Acceptance Criteria:**
- [x] Update schedules have a reboot-if-pending toggle; when on, update jobs reboot flagged hosts afterwards
- [x] Manual per-host reboot action with pre-flight confirmation
- [x] Rolling reboots: hosts reboot in bootOrder sequence; a host must recover (SSH + health.check) within a timeout before the next host reboots
- [x] A host failing to recover aborts the remaining hosts in that job (already-rebooted hosts are not re-touched)
- [x] Self host: skipped in auto-reboots (audited, with warning); manual reboot request refused with a clear error
- [x] Every reboot and recovery probe audited via the step contract; job center shows reboot steps with live status
- [x] Tests green (steps via mocked executor, ordering, abort-on-failed-recovery, self-host guards)

#### Feature: Post-update verification (M3.3)
**Description:** Update jobs verify each scoped host before and after updating: a `host.verify` step runs the fixed SSH health probe plus operator-declared service checks (TCP connect from the app to each declared port, so no distro-specific tooling is needed on hosts). A host failing the pre-check is skipped for updates; a host failing the post-check is excluded from the reboot roll and marks the job failed. Verification is a per-schedule toggle, default on.
**Acceptance Criteria:**
- [x] Update schedules have a verify toggle (default on); update jobs run `host.verify` before and after updates on each scoped host
- [x] Operators declare per-host services (name + port); `host.verify` TCP-connects each from the app and reports results per service
- [x] Docker hosts are also covered automatically: published container ports are discovered via `docker inspect` (structured JSON) and verified alongside declared services; 127.0.0.1-only publishes are skipped
- [x] Pre-check failure skips that host's updates (audited); other hosts continue
- [x] Post-check failure excludes the host from the reboot roll and marks the job failed
- [x] Services editable in the Guests host EDIT drawer (wholesale replace via hosts PATCH)
- [x] Every verification is audited via the step contract; results visible as job steps
- [x] Tests green (verify step via mocked executor/socket, pre-check skip, post-check reboot gate)

#### Feature: Compose stack inventory + selective updates (M3.6)
**Description:** YAHLM learns what compose stacks run on each host, what versions they are on, and whether updates are available — then lets the operator update stacks selectively instead of blind whole-host rolls. A nightly scan caches results so overview surfaces stay fast; registry queries run **on the host** via its own docker credentials (YAHLM stores no registry secrets). The Guests section is renamed **Infra** and gains a compose-stacks panel; the dashboard gains a services strip and a hosts-needing-updates card.
**Acceptance Criteria:**
- [x] Nightly `stacks.scan` per docker host (reuses the scheduler): `docker compose ls` + `docker inspect` → per project: services, image tags, digests, OCI version labels, config files; cached in the DB
- [x] Update-available detection via on-host registry queries (`docker manifest inspect`/`buildx imagetools inspect`, host creds cover private registries); pinned tags additionally get current→latest version display via registry tag lists (Docker Hub/GHCR, app-side, cached, best-effort — failures degrade to "update available" without version numbers)
- [x] Nightly OS check on hosts in enabled schedule scopes (`apt list --upgradable` / `dnf check-update` over SSH), cached, feeding a hosts-needing-updates dashboard card
- [x] Compose-only inventory with a drift badge when running containers diverge from the compose project; standalone containers stay listed-but-untouched
- [x] Infra page (renamed from Guests) shows PVE guests, SSH hosts, and compose stacks (project, host, current, latest, age, badges); per-host CHECK NOW re-runs the scan on demand
- [x] Dashboard: services strip (stacks total / updates available / breaking-risk slot reserved for M3.7) + hosts-needing-updates card
- [x] `container.update` becomes stack-scoped: schedules pick stacks per host (default: all = current behavior); ad-hoc per-stack UPDATE button
- [x] Scans and selective updates audited via the step contract

#### Feature: Changelogs + breaking-change surface + CVE matching (M3.7)
**Description:** For images that map to a GitHub repo, fetch release notes (GitHub Releases API) for the current..latest range and show them inline before updating; major version bumps are flagged as potentially breaking. CVE matching uses GitHub Security Advisories repo-scoped: advisories whose affected ranges intersect the running version are flagged on the stack ("app CVEs from the project's own advisories — not an OS-layer scan"). Image→repo mapping precedence: OCI `org.opencontainers.image.source` label (captured at scan), then a curated built-in map; unmapped images link out. Fills the breaking-risk slot on the dashboard services strip.
**Acceptance Criteria:**
- [x] OCI source label captured in stack scan; mapping precedence label → curated map → null (link-out)
- [x] GitHub Releases notes fetched inline for the upgrade range (current..latest), cached 6h, optional token from Secret store (anon 60/hr → 5000/hr)
- [x] Major bumps flagged "potentially breaking" in the stack list, pre-flight summary, and dashboard strip
- [x] GHSA advisories fetched per mapped repo; running-version intersection flags stacks with CVE count; failure degrades to no badge (never blocks updates)
- [x] UI labels CVE data as app-level ("not an OS-layer scan")
- [x] Unmapped images degrade gracefully to a link-out; fetch failures never block updates
- [x] Tests green (mapping precedence, range notes, major-bump flags, advisory intersect, degrade paths); audited fetches

#### Feature: Email reports after jobs complete (M3.4)
**Description:** Every completed job (scheduled or manual — update, reboot, stack) emails the operator a plain-text report when the email channel is enabled (the M2.3 Settings toggle + env SMTP). One rule, no new settings: scheduled runs give the "nightly update worked" heartbeat; report failures never affect the job result.
**Acceptance Criteria:**
- [x] Report sent from the single `finishJob` choke point for all job kinds/triggers
- [x] Subject `[YAHLM] <kind> <status> — ok/total steps ok`; body lists failed steps first with output tails, then ok steps, plus job id, trigger, schedule, timings
- [x] Reuses M2.3 email channel (toggle + env SMTP); no send and no audit noise when disabled or unconfigured
- [x] Send audited as `notify.report` (ok/fail); transport failures audited, never thrown into job completion
- [x] Tests green (enabled/disabled, failure report shape, broken transport leaves job succeeded)

---

## Milestone 6 — NOC (network monitoring + topology)

#### Feature: SNMP foundation (NOC.1)
**Description:** Register network devices (UniFi, OPNsense/pfSense, Cisco Catalyst, MikroTik) via SNMP profiles and identify them on demand. SnmpProfile holds version (v2c/v3) + port + a Secret-store reference (community / v3 authPriv keys — never in device tables). `device.identify` reads sysDescr/sysObjectID/sysName/sysUpTime plus ifTable/ifXTable into Device + DeviceInterface; vendor inferred from the sysObjectID IANA enterprise prefix. Polling is NOC.2 — this feature is registration + identify + TEST only. v3 privacy is AES-only (net-snmp DES breaks on Node ≥17 OpenSSL 3).
**Acceptance Criteria:**
- [x] SnmpProfile/Device/DeviceInterface models; profile creds JSON in Secret store, deletable only when unused; devices cascade-delete interfaces
- [x] `GET/POST/PUT/DELETE /api/devices`, `GET/POST/DELETE /api/snmp-profiles` (metadata only), audited `device.*` / `snmpProfile.*`
- [x] TEST probes live SNMP without persisting; IDENTIFY persists sys* + vendor + full interface table (name/alias/MAC/speed/operStatus)
- [x] Devices page under MONITOR: list, add/edit drawer with inline profile creation (v2c community or v3 authPriv), TEST/IDENTIFY actions, expandable interface view; empty state guides SNMP enablement (off by default on UniFi/MikroTik/TP-Link)
- [x] Tests green (vendor inference, creds isolation, TEST ok/fail audited, identify persists interface rows, profile-in-use delete blocked)

#### Feature: Polling + counters (NOC.2)
**Description:** Poll every enabled device on a staggered 60s schedule (rides the ping scheduler pattern) for interface octet counters + operStatus — ifHC* 64-bit preferred, 32-bit fallback with wrap-aware delta. Samples persist as `InterfaceSample` rows (counters, not rates); rates are delta/time at read. Counter reset (negative delta) yields a null-rate interval, graphed as a gap. Rollup ticks 1m→5m at 48h and 5m→1h at 30d, prunes 1h at 1y; rollup runs before prune and is idempotent per interface+tier+bucket. Device-down alerting mirrors PingTarget (status/consecutiveFailures/alertAfter, per-device channels); interface up→down alerts only where `DeviceInterface.monitored` is set (opt-in, default off), using the device's channels. Devices page gains per-interface in/out rate graphs (24h/7d/30d) + MONITOR toggle. Bucket times UTC.
**Acceptance Criteria:**
- [ ] Every enabled device polled every 60s, staggered; samples persisted — verified live against real hardware (≥5 min of samples)
- [ ] Rate API returns correct bytes/sec — fixture tests cover normal delta, counter reset (null), 32-bit wrap
- [ ] Rollup 1m→5m at 48h, 5m→1h at 30d, 1h pruned at 1y; rollup-before-prune; idempotent re-run
- [ ] Device down after alertAfter consecutive failures alerts via device channels; recovery alerts; interface alerts only when monitored (mock-verified)
- [ ] Devices page: per-interface in/out rate graphs, MONITOR toggle, status — browser-verified with real data
- [ ] Server + web suites green, biome clean from repo root

---

## Future Milestones

- **M2 — Monitoring:** PVE/PBS dashboards; health checks (liveness, service endpoints, guest agent); alerting.
- **M3 — Updates:** scheduled updates for hosts/guests/containers; reboot orchestration; post-update health verification; email reports via external SMTP relay.
- **M4 — Backups:** PBS job status + stale-backup alerts; automated restore testing (restore to a scratch guest, verify boot).
- **M5 — Migration:** cross-node container migration between VMs, informed by dockermigrate's approach (SSH + rsync, dry-run, rollback), reimplemented in this codebase.

Full acceptance criteria will be defined when each milestone starts.

## Non-Functional Requirements

- Passkey-only auth; secrets AES-GCM encrypted at rest; audit trail on every action
- Responsive UI; long operations as background jobs with live status
- Scale from 2 nodes upward; offsite node over VPN
- Mixed guest distros (Debian, RHEL, others) — nothing distro-specific without abstraction

## Open Questions

- [ ] Exact Proxmox API token minimal privilege set per feature — Owner: operator, Due: M1 implementation
- [x] Which PVE node hosts the app itself — resolved 2026-10-01 by design: `self` flag on Host marks the app host; reboot deferral lands in M3.2 (works whether the app lives on a PVE node or not)
- [ ] Tamper-evidence (hash-chained audit log) deferred — revisit if threat model changes — Due: TBD
