"""Offline integrity check for a copied local audit export (not an authenticity proof)."""
import json

from .models import fingerprint


def verify_export(document: dict) -> dict:
    try:
        audit_id = document["audit_id"]
        previous = "0" * 64
        events = document["events"]
        for index, event in enumerate(events, 1):
            payload = json.loads(event["payload"])
            body = {"audit_id": audit_id, "seq": event["seq"], "event_id": event["event_id"],
                    "at": event["at"], "actor": event["actor"], "kind": event["kind"],
                    "payload": payload, "previous_hash": event["previous_hash"]}
            if event["seq"] != index or event["previous_hash"] != previous or \
                    fingerprint(body) != event["content_hash"]:
                return {"valid": False, "reason": "EVENT_CHAIN_INVALID", "sequence": index}
            previous = event["content_hash"]
        claimed = document["chain"]
        if claimed["valid"] is not True or claimed["event_count"] != len(events) or claimed["tip_hash"] != previous:
            return {"valid": False, "reason": "CHAIN_SUMMARY_MISMATCH"}
        standards = {row["id"]: row for row in document["standards"]}
        bindings = {row["id"]: row for row in document["bindings"]}
        runs = {row["id"]: row for row in document["runs"]}
        batches = {row["id"]: row for row in document.get("batch_runs", [])}
        for event in events:
            payload = json.loads(event["payload"])
            if event["kind"] == "standard.confirmed":
                record = standards[payload["standard_id"]]
                content, manifest = json.loads(record["content"]), json.loads(record["manifest"])
                if fingerprint(content) != payload["content_hash"] or \
                        fingerprint(manifest) != payload["manifest_hash"] or \
                        content["candidate_manifest_sha256"] != payload["manifest_hash"] or \
                        manifest["selected_pages"] != payload["selected_pages"]:
                    return {"valid": False, "reason": "STANDARD_HASH_MISMATCH"}
            elif event["kind"] == "binding.confirmed":
                record = bindings[payload["binding_id"]]
                if json.loads(record["content"]) != payload["binding"]:
                    return {"valid": False, "reason": "BINDING_MISMATCH"}
            elif event["kind"] == "verification.completed":
                record = runs[payload["run_id"]]
                if fingerprint(json.loads(record["request"])) != payload["request_hash"] or \
                        json.loads(record["result"]) != payload["result"]:
                    return {"valid": False, "reason": "RUN_MISMATCH"}
            elif event["kind"] == "batch.completed":
                record = batches[payload["run_id"]]
                if fingerprint(json.loads(record["request"])) != payload["request_hash"] or \
                        fingerprint(json.loads(record["result"])) != payload["result_hash"]:
                    return {"valid": False, "reason": "BATCH_RUN_MISMATCH"}
        if any(item.get("intact") is not True for item in document.get("evidence", [])):
            return {"valid": False, "reason": "EVIDENCE_CHANGED_AT_EXPORT"}
        return {"valid": True, "event_count": len(events), "tip_hash": previous,
                "limitation": "Self-consistency only; full replacement or deletion requires external witness to detect."}
    except (KeyError, TypeError, ValueError, IndexError):
        return {"valid": False, "reason": "MALFORMED_EXPORT"}
