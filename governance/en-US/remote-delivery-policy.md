---
document_id: OPS_PLATFORM_V2_REMOTE_ACCESS_AND_DELIVERY_POLICY_V1
version: V1
---

# Remote access and component delivery for V2.0

<a id="authority"></a>
## Authority and execution environment

This policy applies to Codex, development agents and all V2 deliveries. The source repository is `srinnnn/ops-platform-v2`, recorded at `5f7123152cb2d9bba3d0b529a959e197868a4ea5`. Author, review, modify and execute development scripts on local Windows. Use local workspaces for tests, dependency checks, file reconciliation, commits, audit records and rollback preparation. Authorized local clients may read corporate GitLab, Jenkins, BEE, ACR and necessary server health, state and logs, within existing permissions and rate limits.

Server terminals reached by SSH, VNC or remote desktop allow explicit read-only inspection. Creating, writing, replacing or removing files, shell redirection, writing heredocs, script-based file writes, changing environment variables or configuration, and installing or updating software are prohibited on servers. This boundary covers Jenkins, Nginx, Docker, deployment and database administration.

<a id="targets"></a>
## Repositories and build branches

| Directory | Corporate GitLab repository | Existing BEE/Jenkins build branch |
| --- | --- | --- |
| frontend/ | ops-portal | build/portal-bee-static-build |
| backend/ | ops-core | main |
| functions/ | ops-p1-data | master |

Default targets are unchanged. Historical joint delivery is limited to the existing `ops-p1-data` branch, application and build job in the [original authorization](https://github.com/srinnnn/ops-platform-v2/blob/7306631645d973796cc2326f08043a47438cc8da/governance/en-US/remote-delivery-policy.md). No other branch is allowed. `scripts/check_delivery_source.py` retains source, company object, file preservation, build and image checks. Service exclusions require the actual baseline after the approved removals. Keep the original sources and history with no new deletion exemption.

Reconcile approved files against each verified corporate base. Preserve corporate assets, history and rollback versions. Never replace a component repository with the whole monorepo. Portal retains its root build, Node 24, pnpm 11.19.0, Nginx, SIT and registry parameters. Review P2 asset assembly and P2/P3 same-origin routes. Core retains its 50 registered company-only paths, SIT profile, release files and root build context and adopts the shared-node image cleanup correction. Keep the Functions P4 pilot, verify P1 offline inputs, review formal P2 dependencies and workbench assembly separately, and retain opt-in P3 and Core authorization. Record P4-only, P1/P4 pilots, four-domain integration and formal four-domain delivery independently.

<a id="gates"></a>
## Risks and stop conditions

Never use a test branch, merge request, webhook delivery or intentional build event to probe automation. Never repeat a command with possible resource or release effects. On HTTP 403, rate limiting, timeout, authentication failure or unexpected trigger activity, stop the affected operation immediately, preserve evidence and do not retry automatically. Record unreadable settings as UNKNOWN. Block writes while their effects are uncertain.

GitLab pushes, remote branches and MRs, hook or job changes, BEE triggers, Harbor/ACR writes and tag changes, deployment, database and runtime changes each require verified effects and corresponding authorization. Establish effective BEE triggers before a GitLab push and registry writers, tag protections and consumers before publishing an image. A one-time GitHub review branch/Draft PR authorization applies only to its specified GitHub review.

<a id="maintenance"></a>
## Planned maintenance and recovery standard

Prefer a compatible rolling release. Schedule downtime only when versions cannot safely overlap or registration renewal or migration requires exclusive access. These requirements do not claim that automated switching is deployed or grant terminal writes, data changes or release authority.

### Service and Portal behavior

- Serve maintenance requests with a dedicated Go HTTP service on the configured BEE port and health path. Run unprivileged with read-only executables and minimum permissions. Give it no database or business credentials or business data mounts. Do not start Core, schedulers or migrations. Never use networking utilities to invoke a shell or script to handle requests.
- Return 200 on the configured health check (for example, `GET /customize_health`) when the responder works reliably. Readiness controls admission of maintenance traffic only. Provide separate read-only status indicating business unavailability without internal details. Probe success cannot establish business recovery.
- Return HTTP 503 with an explicit maintenance marker and `Cache-Control: no-store` for affected business requests. Execute no writes. Include `Retry-After` only when a reliable interval is known. Keep the maintenance notice reachable throughout the switch.
- Portal recognizes the marker and tells users that maintenance is in progress, to avoid resubmitting and that the page will return automatically. Offer a manual status check and poll with capped backoff. Retain the current view and safe unsaved input. Maintenance must not trigger logout. Recheck the session and permissions before restoring the page. Resolve uncertain submissions through receipts without automatic replay.

### Switching, rollback and acceptance

1. **Prepare.** Check authorization, window, builds and security scans. Pin full digests for current, candidate and maintenance images. Verify probes, shutdown hooks, configuration and data compatibility and the rollback path. Stop before switching if an exclusive step lacks a safe execution path.
2. **Drain.** Suspend new writes, dispatch, timers and claims. Let active work finish and record receipts. Confirm execution, uploads, validation and writes have drained. Preserve queued work and reconcile unknown outcomes separately. Switch to maintenance and confirm old replicas and background writers have stopped before exclusive work.
3. **Run separately.** Use an approved one-time job for renewal or migration, scoped to the environment, version, identity and permissions. Check preconditions and read back registration and migration results. Stop on uncertainty and reconcile before considering a retry. Routine releases must not depend on uploading programs or running commands in container terminals.
4. **Restore or roll back.** Keep the maintenance route active while starting candidates in dependency order. Check every replica digest and readiness, registration, data connectivity and controlled business tests. Restore traffic and dispatch only after success. Reconcile queued work for loss or duplication. On failure, automate rollback only within verified compatibility and authorization, then verify the prior version. Keep maintenance active and escalate if registration or data cannot safely be restored.
5. **Record evidence.** Retain release and job IDs, execution identity, timestamps, digests, switch and rollback results. Verify the user notice, write rejection, recovery and failure paths. Check that maintenance replicas and temporary artifacts are gone and review shutdown hooks and security alerts. Exclude credentials, personal data and request bodies.

<a id="audit"></a>
## Sequence, audit and rollback

1. Read the fixed source and component trees locally. Read each remote target branch and HEAD, prepare the file map, adapt and test on Windows.
2. Create an independent delivery commit on each verified target parent. Submit to ChatGPT for independent technical review. Check for drift since approval, effective triggers and write risks.
3. Obtain separate authorization for the target before a formal GitLab write. Build through the existing BEE/Jenkins chain. Read back the checkout SHA, build number and full manifest digest for every registry destination. ChatGPT determines whether to advance.
4. Retain SOURCE_SHA, SOURCE_TREE_ID, TARGET_BASE_SHA, DELIVERY_SHA, the file map, corporate-file retention, actual build SHA and number, full digest, risk result and rollback plan per component. Record local checks, historical receipts and the current BEE build separately. Roll back using a reviewed revert after rechecking triggers and authorization. Image and deployment rollback use separately verified digests.

The initial default authorization record (not overriding later approved action packages) is `REMOTE_READ_ONLY=ALLOWED`, `LOCAL_SCRIPT_DEVELOPMENT=ALLOWED`, `SERVER_TERMINAL_WRITE=FORBIDDEN`, `REMOTE_WRITE=CONTROLLED`, `GITLAB_PUSH=NOT_AUTHORIZED`, `BEE_TRIGGER=NOT_AUTHORIZED`, `ACR_PUSH=NOT_AUTHORIZED`, `SIT_DEPLOYMENT=NOT_AUTHORIZED`, `PRODUCTION_RELEASE=NOT_GRANTED`, `PRODUCTION_DEPLOYED=NOT_RUN` and `LIVE=NOT_RUN`.


2026-12-08：后续开发范围以[基础边界](foundation-boundary.md)为准。过去的具体构建、迁移和SIT切换授权及实绩以固定验收证据为准，不因上述初始默认值被撤销；也不外推为新业务或生产权限。每次执行核对已有授权，范围相同不重复索要，范围扩大按负责人先问清单处理。 / Subsequent work follows the [foundation boundary](foundation-boundary.md). Retain scoped approvals and actual evidence from accepted deliveries; initial defaults neither revoke those approvals nor grant new business or production rights. Reuse identical authorization and seek approval only for expanded scope.
