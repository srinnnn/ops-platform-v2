---
document_id: OPS-PLATFORM-V2-SOURCE-SELECTION
version: 1.0
---

# Source selection and recovery

<a id="sources"></a>

## Source decisions

The [source register](../source-refs.json) identifies selected branches and open PRs. The [history register](../source-history.json) lists remote branches and tags, local branch tips at different revisions, and source PR heads at inventory time. Original authors and parent history remain in the source Git objects. Retrieve the exact commit in its original repository or local audit mirror. Original release archives, operational settings and business data stay in their controlled locations.

| Source | V2 disposition |
| --- | --- |
| ops-platform-docs | ADAPT approved ADR-024 and V2 governance. Use the [decision record](https://github.com/srinnnn/ops-platform-docs/pull/32) and the source documentation center for prior decisions. |
| ops-portal | MOVE the selected Portal branch to `frontend/`. MOVE the PR 5 P2 UI into `frontend/modules/p2-image/` for assembly tests. Portal activation requires verified authorization and CSRF. |
| ops-core | MOVE the main Go module under `backend/`. ADAPT isolated CI configuration and preserve the original production checks. |
| ops-p1-data | MOVE the selected shared P1/P4 branch into `functions/`. Keep the other active P1 candidates and standalone applications in original history for evaluation. Import the additive P3 preview files from PR 14 without applying its unrelated deletions. |
| ops-p2-image | MOVE the PR 4 backend to `functions/p2-image/`. Retain the Core access contract. |
| ops-p3-config | KEEP the original design and documentation baseline. The executable preview candidate originates in the shared repository. |
| ops-p4-review | KEEP the original design and documentation baseline. The executable review application originates in the shared repository. |

The ANF/HCO daily reporting candidate from shared-source PR 16 is retained under `functions/p1_anf_daily/`. Four synthetic workspace tests passed. Runtime credentials, Core grants for both brands and Portal routing require verification. Earlier ANTA, Rituals and Columbia branches contain reverted code or depend on external runtime inputs and are preserved by original SHA. The ANTA catalog derived from the official input workbook and the packaged plugin remain at their controlled source locations.

<a id="rollback"></a>

## Recovery before and after cutover

The V2 feature branch has no authority to switch traffic. Before cutover, original repositories and environment entry points stay available. A rejected import can be reverted on the feature branch using a new commit. Keep source refs, pending PRs and uncommitted worktrees for comparison. After an authorized deployment, revert the affected target to the last **environment-verified** immutable image and matching configuration. Confirm health, employee authorization, data compatibility and audit readback before restoring traffic. If compatibility or the prior digest is unknown, hold the cutover. Database operations require their own approved recovery procedure.
