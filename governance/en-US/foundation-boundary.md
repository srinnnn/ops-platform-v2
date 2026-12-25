---
document_id: OPS_V2_FOUNDATION_BOUNDARY
version: 1
---

# V2 foundation boundary and module delivery guide

<a id="milestone"></a>
## Milestone

A1–A24 completed the first foundation and native device-connection stage on 2026-12-07, not the entire software programme or a production launch. Future modules have separate acceptance denominators and do not inherit 100%. The timestamped [baseline](../foundation-baseline.json) records source, builds, images and evidence; it is not a live environment query. Resume from the task state and verify Git and runtime before side effects. Historical candidate manifests retain their original meaning.

<a id="ownership"></a>
## Ownership

Portal owns the approved welcome page, UAC entry, employee workspace, superadmin console, application discovery and authorized interactions. Core owns identity binding, employee/brand/application/module/action/expiry authorization, feedback, generic tasks and coordination, file authorization, receipts, audit, scheduling and controlled dispatch. Business rules, collectors, processing algorithms and brand-specific executors belong to business modules. The native client currently owns approved personal-device status and heartbeat; being online grants no business execution, brand or browser-control rights and promises no automatic credential renewal.

Names such as task, execution or workspace do not classify code as disposable business Functions. Trace actual callers and data ownership. Reuse current capabilities before adding shared services; require a real consumer and gap rather than a speculative framework. Database and delivery retain historical reads, migrations, compatibility and version provenance.

<a id="functions"></a>
## Historical Functions

Historical P1–P4 and [project executors](https://github.com/srinnnn/ops-platform-v2/blob/7306631645d973796cc2326f08043a47438cc8da/governance/en-US/foundation-boundary.md) remain OFFLINE / NOT_RELEASED by default. Preserve source, configuration, tests, migrations and history. Check dependencies individually in `functions/` and `frontend/modules/`. Do not delete entire directories or include them automatically in delivery.

Verify navigation, deep links, direct APIs, service identity, claims, dispatch and schedules independently. The foundation must run without Functions. Verify rejection against the actual contract, not a guessed status code. Hidden navigation does not establish that old physical services or schedulers have stopped.

<a id="ui"></a>
## Approved UI

The approved demo and [UI.md](../../UI.md) constrain existing and new pages. Preserve the welcome page, UAC and RSC artwork. Baseline hashes pin the reference assets; recover missing references before UI work. Backend integration does not authorize redesigning approved navigation or page blocks. Reuse task/dialog/detail/authorization/receipt components. New functionality may extend an approved scope without changing other confirmed pages. Ask the owner for a new overall visual direction; routine spacing and styling corrections are handled by the controller.

Verify populated, empty, unauthorized, error, UNKNOWN, loading and recovery states, responsive layouts, keyboard, focus and real interaction/screenshots as affected. Never fill empty real data with demo records.

<a id="workflow"></a>
## One-module delivery

Use the [module task card](../../docs/templates/MODULE_DELIVERY.md) within existing task tracking, not a new approval system.

1. Fix one module's brand, application, P-domain, users, inputs, outputs, exclusions, acceptance nodes and local-versus-live authorization.
2. Read applicable rules, approved UI, OpenAPI and consumers. Trace Portal → Core → executor/client → result. Extend Core for a demonstrated public gap; keep business rules inside the module.
3. Fix identities, application/module/action identifiers, brand isolation, inputs/outputs, file access, task states, failure/UNKNOWN/retry/idempotency, receipt and audit contracts. Unconnected data must be explicit rather than an empty-success fiction.
4. Develop locally in isolation. The controller integrates; independent workers use isolated worktrees and never write the same files. Handoffs include files, reasons, fixed SHA, commands, results and unresolved issues; the controller inspects actual diffs and tests.
5. Complete the local vertical slice and existing-schema incremental migration, authorization failures, file/receipt/audit handling, recovery and relevant historical regression. High-risk changes require independent review, at most two rounds. Do not repeat unaffected passed checks.
6. Bind GitHub source to company component commits by contents and file modes, preserving company history and controlled configuration. Pin BEE builds, digests, packages, migration compatibility and rollback. Check triggers before writes and reconcile unknown outcomes before retrying.
7. Exercise the authorized real SIT path with all replicas and actual identity, data scope and external dependencies. Mock results, local success, HTTP 200, health and image publication cannot replace business acceptance.
8. Record immutable evidence, exclusions and authorization, then release only that module. SIT success does not grant production authorization or open other Functions.

Advance by dependencies; unrelated SIT approvals must not block local work. Ask only for material business choices, permission changes, real-data operations, deletion, keys, external messages, new costs or expanded environment/release scope. Do not ask again for identical authorization already granted.

<a id="data"></a>
## Data and compatibility

UAC authenticates; Core authorizes. No automatic employee registration. Superadmin is the sole management role and ordinary employees cannot access the console. Use the latest explicit roster decisions and real bindings, never historical superadmin flags alone. Preserve records and append migrations; test upgrades from the existing schema. Define coexistence and rollback compatibility rather than deleting migrations or arbitrarily selecting an old image.

Retain PENDING, UNKNOWN, COMMITTED and NOT_APPLIED receipts, readback, acknowledgement, replay protection and maintenance recovery. Upload receipts have a separate contract. A variable toggle alone is not acceptance. The previous backup waiver is specific to its action package and is not a standing waiver for future changes. Respect scoped authorization and recovery requirements. Never expose secrets, passwords, tokens, cookies or full connection strings in code, logs, diagnostics or evidence.

<a id="acceptance"></a>
## Evidence and progress

Distinguish source presence, automated tests, local runtime, real SIT and production. DONE is an operation; VERIFIED is checked acceptance. Progress is verified nodes divided by a fixed applicable denominator, with documented owner scope changes. UNKNOWN never passes.

Protect the foundation regression: welcome and UAC login/logout, employee/brand/application/action isolation, feedback and reply readback, tasks/history, file access, receipts, audit, personal-client connection, independent operation without Functions and rejection of unreleased APIs/deep links. Recheck affected paths rather than restarting unbounded full audits.

<a id="next"></a>
## Subsequent work

Track foundation maintenance, one-module delivery and production preparation separately. Previously approved local module work retains its actual progress. This document grants no new brand access, execution, database or deployment rights. Production gaps such as signing, upgrades, credential expiry policy, backup/restore/retention, complete scheduler inventory, monitoring/on-call and production approval require their own evidence. Do not promise an overall completion percentage or date from this initial milestone.
