# CONTINUITY — Yet Another Home Lab Manager

> Canonical project briefing. Read at session start.
> Stack: TypeScript (Node 22) + Fastify + React/Tailwind + PostgreSQL/Prisma
> Type: Web app (single-operator, passkey auth)

## [PLANS]

### Milestone 1: Foundation (Complete)
Goal: Deployable app — passkey login, encrypted secrets, PVE/PBS + host registration, inventory view, full audit trail, Docker Compose deploy.
- [x] Passkey (WebAuthn) auth for single operator
- [x] Audit log (append-only; all mutations + external calls; UI viewer)
- [x] Encrypted secrets store (AES-GCM, env MASTER_KEY, fail-loud without it)
- [x] Inventory sync (PVE guests/storage, PBS backup jobs)
- [x] Guest host registration: master SSH keypair + bootstrap script; SSH executor
- [x] App shell (branch feature/app-shell): themed sidebar shell, router, dashboard, production SPA serving

### Milestone 2: Monitoring (Complete)
Goal: Live status — ping checks, dashboards, health checks, alerting.
- [x] M2.1: Ping checks engine (targets, scheduler, state machine, dashboard panel)
- [x] M2.2: Live dashboard (cards + guest grid + status strip)
- [x] M2.3: Notifications (email + webhook on state change) (Issue #18, branch feature/18-notifications-state-change)

### Milestone 3: Updates (Complete 2026-11-18)
Goal: Scheduled updates with reboot orchestration, post-update verification, email reports.
- [x] M3.1: Update scheduling (Issue #20, branch feature/20-update-scheduling)
- [x] M3.2: Reboot orchestration (Issue #22, branch feature/22-reboot-orchestration)
- [x] M3.3: Post-update verification (Issue #24, branch feature/24-post-update-verification)
- [x] M3.5: Proxmox SSH host onboarding (Issue #25, branch feature/25-proxmox-host-onboarding, stacked on #24)
- [x] M3.6: Compose stack inventory + selective updates (Issue #28, branch feature/28-compose-stack-inventory)
- [x] NOC.0: UI cleanup + nav regroup (Issue #30, branch feature/30-ui-cleanup-nav-regroup)
- [x] M3.7: Changelogs + breaking-change surface + CVE matching (Issue #32, branch feature/32-changelogs-cve-matching)
- [x] M3.4: Email reports after jobs complete (Issue #34, branch feature/34-email-job-reports)

### Milestone 6: NOC (In Progress)
Goal: single pane of glass — SNMP device monitoring, live topology map with per-link rates, flows later (full breakdown in PLAN.md).
- [x] NOC.1: SNMP foundation (Issue #36, branch feature/36-snmp-foundation)
- [x] NOC.2: Polling + counters (Issue #38, branch feature/38-polling-counters)

### Open Questions
- [ ] Minimal Proxmox API token privilege set (resolve during M1)
- [x] Which PVE node hosts the app — resolved 2026-10-01 by design: `self` flag on Host; reboot deferral in M3.2
- [ ] Restore-test scratch guest placement (before M4)

## [DECISIONS]

- 2026-11-28: Deep-plan validated NOC.2 (polling + counters). Key decisions: interface alerting is OPT-IN via `DeviceInterface.monitored` (default off — a 53-port switch must never spam on access ports), using the device's channels (no per-interface channel pick); ifHC* 64-bit preferred with 32-bit wrap-aware fallback (mod 2³² delta — wraps in 34s at 100Mbps); counter RESET (negative delta) = null-rate interval, graphed as gap not spike; samples store counters not rates (delta/time at read); poll = column-scoped subtree walks (~53 varbinds) not full-table (~950); rollup before prune, idempotent per interface+tier+bucket, UTC buckets; graph ranges 24h/7d/30d; one createMany per device-poll.

- 2026-11-18: M3.4 email job reports — report on EVERY completed job when the email channel is enabled (option A over scheduled-only / failures-only): one rule, zero new settings, heartbeat confirms nightly runs. Hook = the single finishJob choke point (all kinds/triggers); reuses M2.3 toggle + env SMTP; audited as notify.report; send failures never affect the job.
- 2026-11-16: Deep-plan validated M3.7 (changelogs + CVE matching). Key decisions: CVE source = GitHub Security Advisories repo-scoped (app-level CVEs in the current..latest upgrade range) — NOT OSV (indexes packages, not image tags) and NOT trivy/grype (real scanning, ruled out for M7). UI states the limitation plainly ("app CVEs from the project's own advisories — not an OS-layer scan"). Image→repo mapping precedence: (1) OCI `org.opencontainers.image.source` label captured at scan time, (2) curated built-in map, (3) null → link-out (label-as-override, Renovate-style — no DB table). stacks.ts already has the semver-ish range math (versionKey/versionGreater) and tag-list cache pattern to reuse; GitHub token optional via Secret store (anon 60/hr → authenticated 5000/hr); 6h response cache like registryTags; failures degrade to hidden badges, never block updates.
- 2026-11-15: Deep-plan extended: Security milestone (M7) + NOC.7 config backup/drift. Tier-1 security checks only (cert expiry, open-port diff, SSH hardening audit, rogue-device detection, fail2ban oversight) — all ride existing engines; SIEM/IDS/vuln-scanning/EDR explicitly NOT built (dedicated tools exist; YAHLM's edge is orchestration awareness). CVE matching folded into M3.7 scope (image→repo mapping is the shared join key). fail2ban (M7.5): status + ban-spike alerts + audited unban only; jail config management refused (ansible territory); pinned-parser exception to the no-text-parsing principle; M7.3 verifies app host IP in ignoreip to prevent self-lockout deadlock. Sequence: M7 starts after NOC.3 (rogue-device detection needs the device pipeline).
- 2026-11-15: Deep-plan validated NOC expansion (Milestone 6). Goal: single pane of glass — SNMP device monitoring, live topology map with per-link rates, per-conversation flows later; homelab-first, SMB-extensible data model (nullable Device.siteId, scoped SnmpProfile) with NO multi-user UI. "Flows" split: A (topology + per-link rates from SNMP counters) is the milestone core; B (NetFlow/IPFIX/sFlow conversations) is NOC.5 via collector sidecar (nfacctd/goflow2 → JSON → bounded top-N Postgres rollup; Akvorado = documented SMB path) — no Node flow decoders (all abandoned). SNMP client: net-snmp (npm) — only maintained pure-JS lib with full v3 + bulk walks. UniFi topology: HYBRID — UniFi exposes no lldpRemTable via SNMP, so NOC.3 ships LLDP/CDP + ghosts + manual links and NOC.4 timeboxes a spike on the unofficial UniFi controller API. Sequencing locked: NOC.0 UI cleanup → M3.7 + email reports (close M3) → NOC.1. Phase list in PLAN.md §Milestone 6. UI cleanup inventory from scout-verified redundancy audit (stale M3.2 copy, dead PlaceholderPage + /api/master-key + unused dashboard payload fields, node status split-brain, osUpdatesPending never rendered, flat 9-item sidebar, double /api/dashboard pollers, raw-fetch bypasses, Jobs SSE timer leak).
- 2026-10-06: Deep-plan validated M3.6 compose stack inventory (4-round operator interview). Key decisions: nightly cached scan (stacks never block page loads); update-available via ON-HOST digest checks (docker manifest inspect — host creds cover private registries, zero registry secrets in YAHLM); pinned-tag version numbers via app-side Hub/GHCR tag lists (best-effort, cached, degrades to updatable-only); OS check nightly over SSH (apt list --upgradable / dnf check-update); Guests section renamed Infra (nav economy — overview without digging); dashboard gains services strip + hosts-needing-updates card; container.update becomes stack-scoped (default all = current behavior); compose-only inventory with drift badge; standalone containers untouched. Changelogs/breaking-change flags deferred to M3.7 (GitHub Releases, curated mapping).
- 2026-10-04: Deep-plan validated M3.3 post-update verification. Key decisions: per-schedule verifyUpdates toggle (default ON); host.verify step = SSH health.check + TCP-connect of operator-declared HostService ports FROM THE APP (no nc/bash dependency on hosts); pre-check failure skips that host's updates (audited); post-check failure excludes the host from the M3.2 reboot roll and fails the job; services edited in Guests EDIT drawer, wholesale-replaced via hosts PATCH.
- 2026-10-01: Deep-plan validated M3.2 reboot orchestration. Key decisions: rolling reboots in Host.bootOrder sequence (boring strict order instead of a DAG — covers "X must come up first"); recovery gate = SSH reachable + health.check within 10 min before next host; abort roll on non-recovery, never re-touch rebooted hosts; UpdateSchedule.rebootAfterUpdate toggle drives auto-reboot after update jobs; manual per-host reboot via pre-flight-confirmed API; self host never auto-reboots (audited skip) and manual reboot refused (would kill the orchestrator). All work rides the M3.1 job engine.
- 2026-10-01: Deep-plan validated M3.1 update scheduling. Key decisions: PVE/PBS host OS updated via SSH (Proxmox API has no apt endpoint) — operator registers nodes as Hosts, no SSH fields on Node model; containers-in-guests included in M3.1 scope (docker compose projects only, standalone untouched); job engine (Job/JobStep + in-process runner + SSE/poll) is the core new primitive; schedules are weekly day(s)+time with OS/container toggles; per-host failure isolation + reboot-pending surfaced (reboot is M3.2); self-host open question resolved by `self` flag on Host.

- 2026-10-01: Deep-plan validated M2.3 notifications. Key decisions: DB-backed webhooks (editable without container restart) + Alerts UI section; per-target channel pick (email checkbox + webhook multi-select, m-n relation); node transitions alert via all enabled channels; SMTP creds stay in env (email enable flag is a DB setting); per-target notify default OFF; send failures audited as notify.fail, never affect check StepResult.ok.
- 2026-09-28: Initial stack — TypeScript/Node + Fastify + React/Tailwind + Postgres/Prisma; pnpm workspace; Biome; Vitest; Forgejo Actions; Docker Compose deploy.
- 2026-09-28: Deep-plan validated M1. Key decisions: HTTPS+hostname from operator's existing reverse proxy (passkeys require it); standard append-only audit log (hash-chain deferred); master SSH keypair + encrypted secrets store; passkey-only auth; dockermigrate is reference-only for M5.
- 2026-09-28: SSH now, agent later — executor must not leak SSH specifics.
- 2026-09-28: UI/UX guidelines set (docs/UI.md): dark dense console, sidebar nav growing with milestones, dashboard landing, 5-state status tokens, drawers + typed confirms, job center + toasts via SSE, desktop-first/usable-mobile.
- 2026-09-28: Theme — Catppuccin Mocha base, mauve accent. Decorative direction revised to 80s retro-terminal (Alien/MU-TH-UR: chamfered panels, phosphor glow, scanlines, uppercase micro-labels), NOT neon cyberpunk; confined to decorative surfaces. CSS-only animations, reduced-motion support (docs/UI.md §6).
- 2026-09-28: Proxmox access via API tokens where possible, SSH+CLI for gaps.
- 2026-09-29: Project renamed to Yet Another Home Lab Manager (YAHLM); remote moved to GitHub (github.com/ThatDavis/yetanotherhomelabmanager); CI moved from Forgejo Actions to GitHub Actions.
- 2026-09-29: Design principles adopted (docs/ARCHITECTURE.md): step contract `(ctx, params) → StepResult`; ok-boolean for expected failures + throw for bugs; combined tagged output stream; noun.verb step names; composition in TS only (no DSL); no raw exec API endpoint; primitives need ≥2 consumers.

## [PROGRESS]

| Date | What was done |
|------|---------------|
| 2026-09-28 | Project scaffold: pnpm workspace (server + web), Fastify /health, React SPA shell, Prisma/Postgres, Biome, Vitest (all green), Dockerfile + compose, full doc set. Built server smoke-tested live (`/health` → ok). |
| 2026-09-28 | Started feature: App shell (no issue — Forgejo local-only) on branch feature/app-shell. |
|  |    ✓ Catppuccin Mocha + status tokens in Tailwind theme |
|  |    ✓ Router + sidebar shell + section placeholders |
|  |    ✓ Dashboard page (final M2 layout, modest content) |
|  |    ✓ Fastify serves built SPA in production |
|  |    ✓ Tests + full verification |
| 2026-09-29 | Completed feature: App shell. DoD: build/test/lint/secrets PASS; README updated. Chamfered rim borders (two-layer clip-path, 2px) settled after 3 iterations. |
| 2026-09-30 | Started feature: Guest host registration + SSH executor (Issue #2) on branch feature/2-guest-host-ssh-executor. |
|  |    ✓ Prisma Host + AuditEntry + Secret models, initial migration |
|  |    ✓ crypto module (AES-GCM) + minimal secrets store |
|  |    ✓ Master keypair generation + bootstrap script |
|  |    ✓ SSH executor + step contract + health.check probe |
|  |    ✓ API: hosts CRUD + probe + bootstrap + audit read |
|  |    ✓ Guests page UI (table, register drawer, bootstrap viewer, probe terminal) |
| 2026-09-30 | Completed feature: Guest host registration + SSH executor (PR #3). DoD all PASS; end-to-end verified against podman sshd. |
| 2026-09-30 | Started feature: PVE/PBS node registration + connection test (Issue #4) on branch feature/4-pve-pbs-node-registration. |
|  |    ✓ Prisma Node model + migration |
|  |    ✓ Proxmox API client (token auth, TOFU TLS pinning) |
|  |    ✓ node.test step (version + privilege probe) |
|  |    ✓ API: nodes CRUD + test + unpin (token encrypted) |
|  |    ✓ Nodes page UI |
|  |    ✓ Tests + verification (real-TLS mock PVE server) |
| 2026-09-30 | Completed feature: PVE/PBS node registration + connection test (PR #5). DoD all PASS; TOFU lifecycle verified against real-TLS mock. |
| 2026-09-30 | Started feature: Inventory sync (Issue #6) on branch feature/6-inventory-sync. |
|  |    ✓ Prisma Guest model + migration |
|  |    ✓ node.sync step (PVE resources + jobs, PBS datastores) |
|  |    ✓ POST /api/sync + GET /api/guests + per-node sync |
|  |    ✓ Guests page: PVE inventory panel + SYNC button |
|  |    ✓ Nodes page: sync action + result drawer |

|  |    ✓ Tests (two-node mock, per-node isolation, prune, PBS) |
| 2026-09-30 | Completed feature: Inventory sync (PR #7). DoD all PASS; verified against real PVE+PBS (green TEST/SYNC, real guests listed). TLS session-resumption fingerprint bug found + fixed via live testing. |
| 2026-09-30 | Started feature: Passkey authentication (Issue #8) on branch feature/8-passkey-auth. |
|  |    ✓ Prisma Credential + Session models |
|  |    ✓ Auth module (sessions, RP config, guard) + routes (register/login/logout/status/credentials) |
|  |    ✓ Open first-run registration; additional passkeys authenticated |
|  |    ✓ Themed login page + 401 redirect + logout |
|  |    ✓ Settings passkey management |
|  |    ✓ Tests + full ceremony verification (virtual authenticator) |
| 2026-09-30 | Completed feature: Passkey authentication (PR #9). DoD all PASS; full ceremony verified with virtual authenticator + operator's real passkey registered. |
| 2026-09-30 | Started feature: Audit log viewer (Issue #10) on branch feature/10-audit-log-viewer. |
|  |    ✓ GET /api/audit: filters + cursor pagination |
|  |    ✓ Audit page UI (table, filters, expandable rows) |
|  |    ✓ Coverage: auth.logout audited |
|  |    ✓ Tests (filters, pagination) |
|  |    ✓ Browser verification with real data |
| 2026-09-30 | Completed feature: Audit log viewer (PR #11). DoD all PASS; browser-verified with real data. |
| 2026-09-30 | Started feature: Secrets management (Issue #12) on branch feature/12-secrets-management. |
|  |    ✓ crypto: explicit-key support |
|  |    ✓ secrets module: list, guarded delete, rotateMasterKey (oldKey param) |
|  |    ✓ API: list, rotate-key, guarded delete (audited) |
|  |    ✓ Settings SECRETS panel (typed-confirm rotation) |
|  |    ✓ Tests + rotation mutex + serial test pool |
| 2026-09-30 | Completed feature: Secrets management (PR #13). DoD all PASS; container deployment verified end-to-end (podman). |
| 2026-10-01 | Started Milestone 2: Monitoring. Started feature: Ping checks engine (Issue #14) on branch feature/14-ping-checks. |
|  |    ✓ PingTarget + CheckResult models |
|  |    ✓ ping executor + ping.check step (alertAfter state machine) |
|  |    ✓ In-process scheduler + retention pruning |
|  |    ✓ Targets CRUD API (audited) |
|  |    ✓ Dashboard targets panel |
|  |    ✓ Tests + scheduler verification |
| 2026-10-01 | Completed feature: Ping checks engine (M2.1, PR #15). DoD all PASS; scheduler verified live. |
| 2026-10-01 | Started feature: Live dashboard (M2.2, Issue #16) on branch feature/16-live-dashboard. |
|  |    ✓ Node status fields + nodeTest recording |
|  |    ✓ Scheduler node checks (5 min) |
|  |    ✓ GET /api/dashboard aggregation |
|  |    ✓ Cards + liveness + activity + strip grid |
|  |    ✓ Sidebar chip live |
|  |    ✓ Tests + browser verification |
| 2026-10-01 | Completed feature: Live dashboard + Uptime tab (M2.2, PR #17). DoD all PASS; browser-verified dashboard/tab/modal. |
| 2026-10-01 | Started feature: Notifications on state change (M2.3, Issue #18) on branch feature/18-notifications-state-change. Deep-plan validated: DB webhooks + Alerts UI, per-target channel pick, node transitions via all enabled channels, SMTP creds in env. |
|  |    ✓ Schema: Webhook + Setting models, PingTarget notify/notifyEmail + m-n webhooks; migration |
|  |    ✓ notify module: email (nodemailer) + webhook (fetch), audited, never throws |
|  |    ✓ Transition hooks: pingCheck (per-target routing) + nodeTest (all enabled channels) |
|  |    ✓ API: webhooks CRUD + test-send; targets accept channel fields |
|  |    ✓ UI: Alerts page (email toggle + webhook CRUD), Uptime form channel pick |
|  |    ✓ Tests + docs (.env.example, SPEC.md, PLAN.md) |
| 2026-10-01 | Completed feature: Notifications on state change (M2.3, PR #19). DoD all PASS (server 56/56, web 12/12); browser-verified + live-restarted on local server. Milestone 2 complete. |
| 2026-10-01 | Started Milestone 3: Updates. Started feature: Update scheduling (M3.1, Issue #20) on branch feature/20-update-scheduling. Deep-plan validated: PVE/PBS updated via SSH-as-Host, compose-only containers, job engine is core new primitive. |
|  |    ✓ Schema: UpdateSchedule + Job + JobStep models, Host.self flag, migration |
|  |    ✓ Steps: os.update (apt/dnf detect, reboot-pending) + container.update (compose projects), mocked-executor tests |
|  |    ✓ Job runner: persistent execution, per-host serialization, continue-on-failure, SSE endpoint |
|  |    ✓ Scheduler + API: auto-trigger weekly schedules, run-now with pre-flight, schedule CRUD |
|  |    ✓ UI: Updates page (schedule editor + pre-flight) + job center live status |
|  |    ✓ Built: UpdateSchedule/Job/JobStep models (+Host.self); updates.ts (os.update apt/dnf + reboot probe, container.update compose-only); jobs.ts runner (serial queue, continue-on-failure, deleted-mid-job guard, per-job + global SSE); schedules API + weekly scheduler tick; Updates page, Jobs job center, toasts (server 74/74, web 12/12); browser-verified full flow incl. live SSE step + toast |
| 2026-10-01 | Completed feature: Update scheduling (M3.1, PR #21). DoD all PASS (1 WARN: no web component tests for new pages, matches convention); live browser verification; real-host run pending on homelab. |
| 2026-10-01 | Started feature: Reboot orchestration (M3.2, Issue #22) on branch feature/22-reboot-orchestration. Deep-plan validated: bootOrder rolling with recovery gate, abort on non-recovery, self-host refused. |
|  |    ✓ Schema: Host.bootOrder, UpdateSchedule.rebootAfterUpdate, migration |
|  |    ✓ host.reboot step (send + poll recovery w/ health.check, 10-min timeout), mocked tests |
|  |    ✓ Reboot rolls in jobs.ts (bootOrder sort, recovery gate, abort on failure, self skip) + manual reboot job |
|  |    ✓ API: schedule toggle, POST /api/hosts/:id/reboot (self refused), hosts PATCH bootOrder |
|  |    ✓ UI: schedule toggle, Guests bootOrder + REBOOT typed-confirm, job center reboot steps |
|  |    ✓ Built: Host.bootOrder + UpdateSchedule.rebootAfterUpdate + Job.kind/_HostToJob (+JobStep.finishedAt/ok default for running rows); host.reboot step (send + 10-min recovery poll via health.check); rolling rolls low→high bootOrder with abort-on-non-recovery; self host auto-skip (audited) + manual refusal (409); Guests EDIT drawer (notes/self/bootOrder) + typed-confirm REBOOT modal; browser-verified incl. live running-step rows (server 83/83, web 12/12) |
| 2026-10-04 | Completed feature: Reboot orchestration (M3.2, PR #23). DoD all PASS (1 WARN: no web component tests, matches convention); browser-verified; real recovery cycle pending on homelab. Note: dev DB is podman container yahlm-pg — start it before tests. |
| 2026-10-04 | Started feature: Post-update verification (M3.3, Issue #24) on branch feature/24-post-update-verification. Deep-plan validated: verifyUpdates default ON, app-side TCP service probes, pre-check skip + post-check reboot gate. |
|  |    ✓ Schema: UpdateSchedule.verifyUpdates (default true), HostService model, migration |
|  |    ✓ host.verify step (SSH health.check + TCP service probes from app), mocked tests |
|  |    ✓ jobs.ts wiring: pre-check skip, post-check reboot gate + job failure |
|  |    ✓ API: schedule toggle, hosts GET services, PATCH wholesale replace |
|  |    ✓ UI: verify toggle, services editor in Guests EDIT drawer |
|  |    ✓ Built: UpdateSchedule.verifyUpdates (default ON) + HostService model + JobStep.phase; serviceprobe.ts (app-side TCP, Promise.withResolvers); host.verify step; pre-check skip (audited host.update.skip, job stays ok) + post-check gate (fails job, excludes host from roll); hosts PATCH wholesale service replace; Guests services editor + Jobs phase badges; browser-verified live pre-check skip (server 91/91, web 12/12) |
| 2026-10-05 | Started feature: Proxmox SSH host onboarding (Issue #25) on branch feature/25-proxmox-host-onboarding (stacked on #24). Operator ask: automate PVE host setup — URL already holds the hostname; bootstrap stays manual (Proxmox has no exec API). |
|  |    ✓ POST /api/nodes/:id/register-host (hostname from node URL, idempotent, audited) + guest.agent-ips step (qemu agent network-get-interfaces; loopback/link-local skipped; LXC untouched) |
|  |    ✓ Nodes page HOST action (register + inline bootstrap script) + AGENT IPS drawer (per-VM REGISTER buttons) |
|  |    ✓ Tests against real-TLS mock PVE (server 95/95, web 12/12); stack restarted at :3000 for test drive |
| 2026-10-06 | Completed feature: Post-update verification (M3.3, PR #26, CI green). Merged after #23. |
| 2026-10-06 | Completed feature: Proxmox SSH host onboarding (M3.5, PR #27, CI green). Retargeted to main after #26 merged; merged same session. |
| 2026-10-06 | Started feature: Compose stack inventory + selective updates (M3.6, Issue #28) on branch feature/28-compose-stack-inventory. 4-round operator interview = deep-plan; design in docs/SPEC.md §M3.6. |
|  |    ✓ Schema: ComposeStack model + Host OS-check cache fields, migration |
|  |    ✓ stacks.scan + os.check steps, nightly scheduler, check-now endpoint, mocked tests |
|  |    ✓ Update-available: on-host digest checks + Hub/GHCR tag lists with cache |
|  |    ✓ UI: Infra rename + stacks panel + dashboard strip/hosts card + stack-scoped container.update |
|  |    ✓ Built: ComposeStack + Job.project + UpdateSchedule.containerProjects; stacks.ts (scan w/ drift via config-hash, os.check, on-host buildx digest compare, Hub/GHCR tag lists 6h cache, degrade-to-null); nightly 03:xx scheduler; stack jobs (kind=stack); /api/stacks + per-stack update + /api/hosts/:id/scan; Infra page (stacks panel, CHECK NOW), dashboard cards, schedule stack picker; live-verified against REAL homelab host (13 stacks, real update-available + latest versions) — server 107/107, web 12/12; fixed test-isolation leak (nightly scan wrote fixture rows to operator hosts; mock now refuses non-test hosts) |
| 2026-11-16 | Started feature: UI cleanup + nav regroup (NOC.0, Issue #30) on branch feature/30-ui-cleanup-nav-regroup. Scope = audited redundancy list from 2026-11-15 design session (strict, no additions). |
|  |    ✓ Stale copy + dead weight: M3.2 strings, PlaceholderPage, /api/master-key, unused dashboard payload fields |
|  |    ✓ Node status on Nodes page + per-host osUpdatesPending on Infra |
|  |    ✓ Sidebar regroup into sections (MONITOR/INFRA/OPS/SYSTEM groups) |
|  |    ✓ Shared dashboard polling (web/src/dashboard.ts useDashboard — single 30s poller for Dashboard + HealthChip) + paper cuts: apiText() for bootstrap fetches, logout via api(), Login ceremony via api(), 3 full-reload job links → router, nested preflight modal flattened, Jobs SSE fallback timer leak fixed, Guests test wrapped in MemoryRouter |
|  |    ✓ Built: stale M3.2 strings → shipped behavior; PlaceholderPage + /api/master-key deleted (bootstrap test rewritten); unused dashboard hosts/stacks payload fields removed; Nodes page STATUS column (liveness was dashboard-only); Infra OS UPDATES column (osUpdatesPending was collected-but-invisible); browser-verified on :3000 with real data (grouped sidebar, Nodes DOWN badge, hosts ⚠45/⚠15 matching dashboard card, zero console errors) — server 107/107, web 12/12, biome clean |
| 2026-11-16 | Started feature: Changelogs + CVE matching (M3.7, Issue #32) on branch feature/32-changelogs-cve-matching. Deep-plan validated same day: GHSA repo-scoped CVEs, mapping precedence label → curated → null. |
|  |    ✓ Capture OCI source label in stack scan |
|  |    ✓ Image→repo mapping + GitHub client (optional token, 6h cache, degrade) |
|  |    ✓ Release-notes range fetch + API endpoint |
|  |    ✓ GHSA advisory fetch + running-version intersect + CVE flags |
|  |    ✓ UI: changelog view, breaking/CVE badges, dashboard slot |
| 2026-11-17 | v Built: changelogs.ts (GitHub client, 6h cache, audited fetches, token via Secret id github-token); repoForImage (label → curated map → null); releaseNotesInRange + advisoriesForVersion (GHSA range intersect); cached reads + background warm so list views never block; GET /stacks annotated (repo/breaking/cves) + GET /stacks/:id/changelog; dashboard strip filled (major/cve counts); Infra badges (MAJOR BUMP, CVE n, per-service changelog drawer); pre-flight confirm on risky stack updates — server 117/117, web 12/12, biome clean; browser-verified against real homelab (vaultwarden 1.36.0 → 15 real GHSA hits, dashboard "1 major · 1 cve", changelog drawer rendered live advisories, pre-flight blocked risky UPDATE). |
| 2026-11-18 | Started feature: SNMP foundation (NOC.1, Issue #36) on branch feature/36-snmp-foundation. Milestone-level deep-plan already validated 2026-11-15; scope = registration + identify + TEST only (polling is NOC.2). |
|  |    ✓ net-snmp smoke test on Node 22|  |    ✓ wire-level verification vs independent responder (GET/GETNEXT/GETBULK); caught + fixed net-snmp v1-default bug; real-hardware probe deferred — no lab device has SNMP enabled yet |
 (v2c get + walk); ✓ schema SnmpProfile/Device/DeviceInterface + migration; ✓ snmp.ts identify + vendor inference; ✓ /api/devices CRUD + TEST + IDENTIFY; ✓ Devices page; ✓ tests 6 new — server 127/127, web 12/12, biome clean; browser-verified (page, drawer, empty-state guidance) |
| 2026-11-28 | NOC.1 real-hardware verification (USW-Pro-24-PoE @ 10.0.0.139, SNMPv3 authPriv SHA/AES — UniFi uses one password for both). Caught 2 bugs the wire responder missed: walk truncation (truthy feedCb return stops net-snmp walks; 53 ifaces → one 20-row batch, first column only) + empty vendor (UniFi reports Broadcom FASTPATH 4413, not 41112). Fixed: adapter extracted w/ void-returning feed callback, sysDescr vendor fallback; regression tests — server 130/130, web 12/12, biome clean. |
| 2026-11-28 | Started feature: Polling + counters (NOC.2, Issue #38) on branch feature/38-polling-counters. Deep-plan validated same day: opt-in interface alerting, ifHC+32bit-fallback counters, reset=null rate, counters-not-rates storage, column-scoped walks. |
|  |    ✓ Schema: interface counter samples + rollup tiers |
|  |    ✓ device.poll step: ifHC octets + oper status, counter-wrap/delta math
|  |    ✓ Scheduler wiring: 60s staggered poll + rollup job
|  |    ✓ Down alerting: device/interface state machine via notify module
|  |    ✓ API: device detail + rate series endpoints |
|  |    ✓ UI: interface rate graphs on Devices page (SVG, uptime-graph pattern) |
|  |    ✓ Tests + live hardware verification vs USW-Pro-24-PoE |
| 2026-11-28 | Completed feature: Polling + counters (NOC.2, PR #39). DoD 5 PASS / 1 WARN (no web component tests, matches convention). 60s ifHC counter poll + oper status on 53 ifaces, samples (48h) → 5m/1h rollup tiers, device/interface down alerting via notify module, MON opt-in toggles, rates API, live throughput graphs on Devices page. Hardware verification caught and fixed the ifXTable column bug (col 6/10, RFC 2233). |

- 2026-11-28 — NOC.2 hardware verification vs USW-Pro-24-PoE (SNMPv3 SHA/AES): device status up, 53 ifaces × 60s polls, rates both directions sane (port 1: in ~13–15Mbps / out ~5Mbps), 5m rollup buckets produced live, browser-verified Devices page (status column, MON toggles, throughput graph, drawer alert section) against real data via auth-disabled throwaway instance on :3100.
| 2026-11-28 | Completed feature: SNMP foundation (NOC.1, PR #37, merged 2026-11-28). DoD 6 PASS / 1 WARN (no web component tests, matches convention). Hardware-verified vs USW-Pro-24-PoE (SNMPv3 SHA/AES): 53 interfaces, vendor inference, full ifTable/ifXTable walks. |
| 2026-11-18 | Completed feature: Email job reports (M3.4, PR #35, CI green, merged 2026-11-18) — **Milestone 3 complete**. DoD all PASS (server 121/121, web 12/12, biome clean, no web changes); live-verified end-to-end (real job, dead SMTP → notify.report FAIL audited, job succeeded). |
| 2026-11-18 | v Built: sendJobReport (notify.ts) — plain-text job report (subject [YAHLM] <kind> <status> — ok/total, failures first with output tails); hooked into finishJob for all kinds/triggers; reuses M2.3 toggle + env SMTP + transporter test seam; audited notify.report; 4 new tests (enabled/disabled/failure-shape/broken-transport) — server 121/121, web 12/12, biome clean; live-verified end-to-end (real job -> ECONNREFUSED audited, job still succeeded). |
| 2026-11-18 | Completed feature: Changelogs + CVE matching (M3.7, PR #33, CI green, merged 2026-11-18). DoD all PASS (server 117/117, web 12/12, biome clean); browser-verified with real GHSA data (vaultwarden 1.36.0 → 15 advisories); pre-flight guard blocks risky stack UPDATE. 1 WARN: no new web component tests, matches convention. |
| 2026-11-16 | Completed feature: UI cleanup + nav regroup (NOC.0, PR #31, merged 2026-11-16). DoD all PASS (server 107/107, web 12/12, biome 89 files); browser-verified on :3000 and :5173 with real data. 1 WARN: no new web component tests, matches convention. Fixed the vite dev proxy (broken since scaffold) found during verification. |
| 2026-11-15 | Completed feature: Compose stack inventory + selective updates (M3.6, PR #29, CI green, merged 2026-11-16). DoD all PASS: build green, server 107/107, web 12/12, biome check . clean (89 files), no secrets/debug leftovers. 1 WARN: no web component tests for new pages, matches convention. |

## [DISCOVERIES]
- 2026-11-28: **ifXTable column OIDs corrected by live hardware.** `POLL_COL.hcIn/hcOut` in snmp.ts initially pointed at `.10/.16`, which on the wire are ifHCOutOctets and ifPromiscuousMode — every port polled "in=real, out=constant 1". Correct layout (RFC 2233): ifHCInOctets=col 6, ifHCOutOctets=col 10; mocks and code both fixed. This is exactly why hardware verification gates the milestone: mock-and-mirror tests pass happily with wrong constants.
- 2026-11-28: Gotcha — `poll.test.ts`/`devices.test.ts` cleanup deletes all `snmp-profile-*` secrets and shares the dev DB. Manually-registered devices lose credentials next test run (polls fail "credentials unreadable"). Dev-only hazard; tests must stay scoped.
- 2026-11-28: Two net-snmp semantics found only on real hardware (USW-Pro-24-PoE, SNMPv3 SHA/AES): (1) a TRUTHY return from the subtree feed callback stops the walk — `(vbs) => acc.push(...vbs)` returns the new length and truncated 53 interfaces to one 20-row GETBULK batch (first column only); the adapter callback must return void. The wire-responder verification missed this because it served <20 rows (single batch). (2) UniFi switches report Broadcom's FASTPATH enterprise OID **4413**, not Ubiquiti's 41112 — enterprise-OID vendor inference alone is insufficient; sysDescr fallback added (USW/USG/UDM/UXG/UCK/UniFi → ubiquiti). Platform OIDs deliberately stay unknown rather than claiming the silicon vendor. Also: UniFi v3 uses ONE password for both auth (SHA) and priv (AES).

- 2026-11-18: net-snmp (npm) createSession defaults to SNMP **v1** — v2c must be pinned explicitly (`version: snmp.Version2c`) or every v2c/v3-only agent rejects the exchange. Found via wire-level verification against a hand-rolled independent SNMP responder (raw-socket BER agent, no library): full GET/GETNEXT/GETBULK walk verified (sys* identity, ifTable/ifXTable join, vendor inference, MAC/speed/status parse). pysnmp/snmpsim agents are broken on Python 3.14 (asyncio UDP transport silent-fails) — don't use them for local SNMP sims.

- 2026-11-16 (resolved same day in NOC.0): `pnpm dev` web mode was broken — vite.config.ts rewrote `/api/*` stripping the prefix while all Fastify routes carry `/api`, so proxied calls returned SPA HTML. Fixed by dropping the rewrite + correcting ARCHITECTURE.md; verified live via :5173 with real data. Browser verification can now use dev mode or the built SPA on :3000.
- 2026-11-15: NOC research (web, sourced): SNMP is disabled-by-default on UniFi/MikroTik/TP-Link/ICX — onboarding UX must guide enablement; UniFi default community is `public`, no SNMP traps, USW Flex/Ultra have no SNMP at all. UniFi exposes no lldpRemTable via SNMP (topology only via controller API). Netgear "Plus"/Easy-Smart (GS3xxE) and most cheap Realtek 2.5GbE switches have NO SNMP — they can only ever be ghosts. Cisco 2960/3560/3750 need IOS ≥ ~12.2(46)SE for LLDP; poll both LLDP-MIB and CISCO-CDP-MIB on Cisco. net-snmp (npm) DES privacy breaks on Node ≥17 OpenSSL 3 — require AES for v3 priv. Flow export: UniFi gateways native IPFIX since UniFi Network 9.1; OPNsense core NetFlow; pfSense CE needs softflowd pkg, Plus native 24.03+; ICX/Omada/Netgear are sFlow-only; classic 2960 has no flow export at all (SPAN + softflowd probe is the fallback). Node flow-decoder libraries are all abandoned — collector sidecar is the only sane path.
- 2026-11-15: `vi.stubGlobal` leaks across test files in the shared single fork — stacks.test.ts's fetch stub broke notify.test.ts's real webhook fetches when the file ran first. Vitest file order is filesystem-dependent on fresh CI caches (local order is skewed by duration cache), so it passed locally and failed in CI. Rule: every stubGlobal needs an `afterAll(() => vi.unstubAllGlobals())` in the same file. Also: dashboard/secrets tests are order-dependent WITHIN their files (later tests assert state created by earlier ones) — never run them with `--sequence.shuffle`.
- 2026-10-01: CI runs `biome check .` from the repo root (85 files, stricter than per-package runs) — it flagged useExhaustiveDependencies errors that `biome check src` inside web/ did not surface. Always run lint from the repo root before pushing; the DoD lint step must use `biome check .`.

- 2026-09-28: Passkeys (WebAuthn) hard-require HTTPS + stable hostname — deployment must sit behind the operator's existing proxy/CA; RP_ID/ORIGIN env must match exactly (top M1 failure mode).
- 2026-09-28: MASTER_KEY loss = unrecoverable secrets; backup documented in .env.example; app refuses to start in production without it.
- 2026-09-28: Docker not available on the dev workstation — compose stack verified statically; runtime deploy verification must happen on the homelab.
- 2026-10-01: zod `.partial()` on a schema with `.default()` fields re-applies the defaults to omitted keys — PATCH {enabled:false} silently wiped webhook names, and target PATCH reset intervalSec/alertAfter/enabled. Update schemas must be plain optionals. Regression-pinned in notify/ping tests.
- 2026-09-30: Node TLS session resumption returns empty peer certificates — any fingerprint pinning must disable session caching (maxCachedSessions: 0).
- 2026-09-30: PVE permissions: /api2/json/nodes works with minimal perms, but /cluster/resources needs the ACL on path "/" — and with Privilege Separation ON, the token needs its OWN ACL entry (user perms don't flow). PVEAuditor on / covers sync.
- 2026-09-30: Virtual authenticators (CDP) don't persist credentials across browser tabs — WebAuthn e2e must run register+login in one tab session. Test DB cleanup must be scoped to test-created rows once real operator data exists.
- 2026-09-30: rotateMasterKey originally decrypted only with the current env key — rotating BACK was impossible; combined with prefix-based test cleanup and parallel vitest workers on one dev DB, this stranded real secrets repeatedly. Fixed with oldKeyHex param + mutex + singleFork pool + scoped cleanup. Never export MASTER_KEY into the interactive shell (test env.ts prefers inherited vars).

## [OUTCOMES]

### App shell (2026-09-29)
- Catppuccin Mocha themed shell (YAHLM wordmark), sidebar nav for M1 sections, dashboard with empty-state CTA, react-router, Fastify serves built SPA with client-route fallback; 7 tests green; verified live + in browser.

### Guest host registration + SSH executor (2026-09-30)
- Host CRUD + master ed25519 keypair (encrypted at rest) + idempotent bootstrap script; SSH executor with combined tagged stream; step contract with mandatory audit (health.check probe); pulled forward minimal crypto + audit writer. Verified end-to-end on podman sshd; 19/19 tests.

### PVE/PBS node registration + connection test (2026-09-30)

- Node CRUD with encrypted API tokens; Proxmox client with TOFU fingerprint pinning (pin/mismatch/unpin); node.test step with version + privilege probes; real-TLS mock test suite. Verified against real Proxmox 2026-09-30.

### Inventory sync (2026-09-30)

- Guest persistence (upsert+prune), PVE storage/jobs summary, PBS datastore summaries; per-node failure isolation; node EDIT drawer; default-port-by-type. Verified green against real PVE + PBS. Two live-found bugs fixed: TLS session-resumption empty-cert mismatch, node.sync skipping TOFU verification.

### Audit log viewer (2026-09-30)
- Filterable/paginated audit read API + dense Audit page with expandable output/params; auth.logout coverage gap closed. Verified in browser with real homelab audit data.

### Passkey authentication (2026-09-30)
- WebAuthn ceremonies via SimpleWebAuthn; DB sessions (30d, revocable); open first-run registration then closed; themed login page; Settings passkey management; /api/* guarded. Verified end-to-end in Chromium (virtual authenticator) and with the operator's real passkey. Gotcha recorded: test cleanup must never delete operator credentials.

### Secrets management (2026-09-30)
- Secrets list (metadata only), guarded delete, master key rotation with typed-confirm UI; rotateMasterKey redesigned with oldKeyHex + mutex after the rotate-back-impossible bug stranded secrets; test suite serialized (singleFork) after repeated cross-worker DB races. Container deployment verified end-to-end via podman.

### Ping checks engine (M2.1, 2026-10-01)
- Manual ping targets with per-target interval + alertAfter; in-process staggered scheduler; state machine with audited transitions; dashboard management panel. Live-verified scheduling; fixed deleted-mid-check race and clip-path drawer trap (portal).

### Live dashboard + Uptime tab (M2.2, 2026-10-01)
- Dashboard went live: summary cards, node liveness (scheduler-driven node tests), recent activity, target strips; config split into the Uptime tab (uptime %, detail modal with SVG latency graph); sidebar chip now real worst-status. Immediately surfaced a real signal (defiant DOWN).

### Proxmox SSH host onboarding (M3.5, 2026-10-06)
- One-click SSH host creation from a Node row (hostname parsed from the node URL, idempotent, audited `node.host-register`; bootstrap script shown inline — Proxmox has no exec API). QEMU guest-agent IP discovery (`guest.agent-ips` step; loopback/link-local skipped, LXC untouched) with per-VM REGISTER on the Nodes page. Real-TLS mock PVE tested (PR #27).

### Post-update verification (M3.3, 2026-10-06)
- `host.verify` step (SSH health + app-side TCP probes) runs pre/post per host on update jobs (schedule toggle `verifyUpdates`, default ON). Pre-check failure skips the host (audited, job stays green); post-check failure fails the job and gates the M3.2 reboot roll. Docker-published ports auto-discovered via `docker inspect` with compose `project/service` attribution, merged with declared HostService rows (PR #26).

### Reboot orchestration (M3.2, 2026-10-04)
- Rolling reboots ride the M3.1 job engine: `host.reboot` step (send + 10-min recovery poll via health.check), rolls ordered by Host.bootOrder with a recovery gate between hosts, abort-on-non-recovery (rebooted hosts never re-touched). Triggers: schedule-level rebootAfterUpdate toggle (auto roll of pending hosts, trigger "auto") + manual per-host reboot (typed-confirm, trigger "manual"). Self host: audited auto-skip + API refusal (409) — rebooting the app's own host would kill the orchestrator.
- JobStep rows now persist from step start (finishedAt null = running) so in-progress steps (e.g. the 10-min reboot poll) are visible live in the job center — two small migrations (finishedAt, ok default).
- Browser-verified: Guests BOOT/[SELF]/REBOOT/EDIT surfaces, self-refusal, typed-confirm → live running step (PR #23).

### Update scheduling (M3.1, 2026-10-01)
- Weekly update schedules (day(s)+time, host scope, separate OS/container toggles) firing as persistent background jobs via a serial in-process runner (Job/JobStep DB rows); per-host failure isolation; per-job + global SSE; job center UI with live status, pre-flight summary before manual runs, completion toasts.
- `os.update` step: apt/dnf/yum auto-detect over SSH, noninteractive with conffiles-kept, 30-min timeout, reboot-pending probe (deferred to M3.2). `container.update`: docker compose projects only, standalone untouched.
- `Host.self` flag resolves the self-host open question by design. Fixed live-found bug: os.update masked SSH connection failures as "no package manager" (regression-pinned). Browser-verified end-to-end (PR #21).

### Notifications on state change (M2.3, 2026-10-01)
- Exactly one alert per transition (target down/recovery, node down/up) to email (env SMTP, nodemailer) and/or DB-backed webhooks (JSON POST, editable without restart, per-target channel pick). Sends audited (notify.send/fail), never affect checks; unknown→up first-check is audited but not alerted. Fixed pre-existing zod .partial() defaults-wipe-on-PATCH bug (regression-pinned). Browser-verified; closes Milestone 2.

### UI cleanup + nav regroup (NOC.0, 2026-11-16)
- Audited redundancy list cleared: stale "deferred to M3.2" copy corrected to shipped behavior; PlaceholderPage + `/api/master-key` + unused dashboard payload fields deleted; Nodes page gained the STATUS column (liveness was dashboard-only); Infra hosts table gained OS UPDATES (`osUpdatesPending` was collected but rendered nowhere — dashboard tap-through dead-ended).
- Sidebar regrouped into MONITOR/INFRA/OPS/SYSTEM groups ahead of NOC pages; single shared `useDashboard` poller (30s) replaces two independent timers; `apiText()` for text endpoints; job links use the SPA router; nested preflight modal flattened; Jobs SSE fallback timer leak fixed.
- Fixed the vite dev proxy (broken since scaffold — stripped `/api` prefix the server requires); `pnpm dev` works now, verified live on :5173 (PR #31).

### Compose stack inventory + selective updates (M3.6, 2026-11-15)
- Nightly cached scan of compose stacks on every registered host (stacks never block page loads); drift detected via compose config-hash; OS update check (apt/dnf) cached alongside. `ComposeStack` model, `Job.project`, `UpdateSchedule.containerProjects`.
- Update-available computed ON the host via `docker buildx imagetools inspect` digest compare — host registry credentials cover private registries, zero registry secrets in YAHLM. Pinned-tag latest versions via Hub/GHCR tag lists, best-effort, 6h cache, degrades to updatable-only.
- `container.update` is now stack-scoped (`kind=stack` jobs; default all = previous behavior); Guests section renamed Infra with stacks panel + CHECK NOW; dashboard gains services strip + hosts-needing-updates card; schedule stack picker.
- Live-verified against the real homelab: 13 stacks, real update-available + latest-version data. Fixed test-isolation leak (nightly scan wrote fixture rows to operator hosts; mock now refuses non-test hosts). Server 107/107, web 12/12 (PR #29).
### Changelogs + CVE matching (M3.7, 2026-11-18)
- `server/src/changelogs.ts`: GitHub client — Releases notes filtered to the `current..latest` upgrade range, GHSA advisories intersected with the running version (semver-ish range math reusing `versionKey`/`versionGreater`). 6h in-process cache, optional token via Secret `github-token` (60/hr → 5000/hr), all fetches audited, failures degrade to null (never block).
- Image→repo mapping precedence: OCI `org.opencontainers.image.source` label (captured at scan into `StackService.source`) → curated built-in map → null (link-out). No DB table — label-as-override.
- List views never block on GitHub: `GET /api/stacks` annotates (`repo`/`breaking`/`cves`) from cache only and warms cold repos in the background; `GET /api/stacks/:id/changelog?service=` is the on-demand blocking view.
- UI: MAJOR BUMP / CVE badges on stack rows, per-service changelog drawer ("app-level advisories — not an OS-layer scan" disclaimer), pre-flight `confirm()` before risky stack updates, dashboard services card `· N major · N cve`.
- Browser-verified with real GHSA data (vaultwarden 1.36.0 → 15 advisories; postgres 18→19beta major flag). Server 117/117 incl. 10 new tests, web 12/12 (PR #33). Milestone 3 has one item left: M3.4 email reports.
### Email reports after jobs complete (M3.4, 2026-11-18)
- Every completed job emails a plain-text report when the M2.3 email channel is enabled — one rule (option A), zero new settings; heartbeat confirms nightly updates ran.
- `sendJobReport` (notify.ts) reuses the M2.3 transporter/toggle/test seam; hooked at the single `finishJob` choke point (all kinds/triggers); subject `[YAHLM] <kind> <status> — ok/total steps ok`, failures first with output tails; audited `notify.report`; send failures never affect the job.
- 4 new tests (enabled/disabled/failure-shape/broken-transport); live-verified (dead SMTP → audited ECONNREFUSED, job succeeded). Server 121/121, web 12/12 (PR #35). **Milestone 3 complete** — next per locked sequence: NOC.1.
### SNMP foundation (NOC.1, 2026-11-28)
- `server/src/snmp.ts`: net-snmp wrapper — `identify()` (sys* scalar GET + ifTable/ifXTable subtree walks, one short-lived session per call), vendor inference (enterprise-OID map + sysDescr fallback), `adaptRawSession` adapter (testable seam alongside `setSessionFactoryForTest`). SnmpProfile (v2c/v3, creds encrypted in Secret store), Device + DeviceInterface models; `/api/devices` CRUD + TEST + IDENTIFY; Devices page. Scope: registration + identify only — polling is NOC.2.
- Real-hardware verification (USW-Pro-24-PoE, SNMPv3 authPriv SHA/AES) caught two bugs the wire responder missed: (1) walk truncation — truthy feed-callback return (`acc.push` length) stops net-snmp walks; 53 interfaces were truncated to one 20-row GETBULK batch; (2) UniFi switches report Broadcom FASTPATH enterprise OID 4413, not Ubiquiti 41112 — sysDescr fallback added, platform OIDs stay unknown. Both regression-pinned.
- net-snmp contract now pinned in code + tests: v2c must be pinned explicitly (defaults to v1); subtree feed callback must return void; DES priv broken on Node ≥17 (AES required); UniFi v3 uses one password for auth+priv. Server 130/130, web 12/12 (PR #37).

### Polling + counters (NOC.2, 2026-11-28)
- 60s staggered counter poll per enabled device (ifHC 64-bit, 32-bit wrap-aware fallback), samples kept 48h then rolled up idempotently to 5m (30d) and 1h (1y) tiers; counter reset = null-rate interval graphed as a gap, never a spike. Device/interface state machine mirrors pingCheck (unknown|up|down, alertAfter) with opt-in MON per interface on the device's channels — a 53-port switch must never spam on access ports. Rates API (24h/7d/30d, tier-selected) + live throughput graphs on the Devices page; drawer exposes poll/alert settings. Hardware verification vs USW-Pro-24-PoE caught the ifXTable column bug (cols 6/10, not 10/16 — .16 is ifPromiscuousMode). Server 140/140, web 12/12, biome clean (PR #39).
