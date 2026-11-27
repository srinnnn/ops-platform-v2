---
document_id: OPS-PLATFORM-V2-MIGRATION
version: 1.0
---

# V2.0 migration and architecture

<a id="architecture"></a>

## Architecture and contracts

Frontend hosts the Portal Shell and Runtime Remotes. Backend provides shared Go Core capabilities. Functions hosts the P1–P4 Python server-side functions. Domain ownership, authorization, and storage boundaries follow ADR-024, ADR-020, and ADR-023. P4 references P3 snapshots or tasks through an approved interface. Employee tools remain controlled client artifacts.

<a id="source-provenance"></a>

## Sources and candidates

The main branches, candidates, and PRs under review in the [source register](../source-refs.json) are distinct migration inputs. Compare deployed entry points and actual dependencies before selecting sources. Preserve original SHAs and authors. Review sensitive objects and access scope before importing Git refs or binaries. Bind candidate artifacts to fixed source and actual build evidence.

<a id="delivery"></a>

## Delivery and rollback

Trigger each target's checks independently according to actual dependencies. Verify the consumers of shared contract changes. Preserve each environment's verified deployment version and rollback steps. The existing approved one-way delivery process to company GitLab and production continues to apply.

On 2026-11-27 PR #1 merged into `main` at `9eb7f29127a1483a928f66dc8ef6a37520a6f1f1`. Its source tree matches the accepted commit `f914a1251eb21a45e20f68f085b460f2886f86ad`. The documentation center registered ADR-024 at `d120494610f15a7ecb8da3e992ed91550ed428d1`. The branch API returned `protected: false`. The team continues to enforce its PR process. [Stabilization report](../../docs/POST_MERGE_STABILIZATION_REPORT.md)
