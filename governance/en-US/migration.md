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

Migration is in progress locally. The GitHub branch protection API returned HTTP 403. Readback shows that target `main` is unprotected. The team must observe the PR process while private-repository protection remains unavailable.
