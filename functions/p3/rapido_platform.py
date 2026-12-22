"""Validate platform P3 drafts and reconstruct only employee-bound confirmations."""

from .api import RAPIDO_APP, RAPIDO_BRAND
from .rapido_activity import Activity
from .rapido_file import COVERAGE, StandardFileError, read_standard_file, valid_registration
from .rapido_preview import _codes, rapido_preview
from .rapido_versions import InvalidStandard, _validate, digest

MODE = "PLATFORM"
SHOP = "sit-rapido-review"


def require(ok):
    if not ok:
        raise InvalidStandard()


def binding(employee, scope, coverage):
    require(valid_registration(scope) and coverage in COVERAGE)
    return dict(mode=MODE, owner=employee, brand=RAPIDO_BRAND, shop=SHOP, application_id=RAPIDO_APP,
                activity=scope, coverage=coverage)


def confirmed_record(employee, rule, snapshot):
    require(snapshot["confirmed_by"] == employee and snapshot["record"]["rule_id"] == rule)
    return {**snapshot["record"], "version": snapshot["version"], "state": "CONFIRMED",
            "standard_sha256": snapshot["standard_sha256"], "confirmed_at": snapshot["confirmed_at"],
            "confirmed_by": employee}


def confirmed(employee, rule, snapshot):
    if snapshot is None:
        return None
    payload = snapshot["payload"]
    original = payload["binding"]
    scope = original["activity"]
    require(scope["rule_id"] == rule and original == binding(employee, scope, original["coverage"]))
    content = payload["content"]
    _validate(content, scope)
    require(digest({"binding": original, "content": content}) == snapshot["standard_sha256"])
    record = confirmed_record(employee, rule, snapshot)
    row = {**record, "binding": original, "content": content}
    require({**Activity.record(row), "confirmed_by": employee} == record)
    return row


def resolve_coverage(scope, approved, prior):
    if prior is None:
        return approved
    require(all(scope[key] == prior[key] for key in ("rule_id", "name", "kind")))
    require(approved in ("UNCONFIRMED", prior["coverage"]))
    return prior["coverage"]


def manual_content(body):
    require(isinstance(body, dict) and set(body) == {"standard", "coverage", "exclusion", "excluded_codes"})
    standard = rapido_preview(body["standard"], RAPIDO_BRAND)["standard"]
    excluded = body["excluded_codes"]
    require(isinstance(excluded, list) and len(excluded) <= 50000)
    return {"standard": standard, "coverage": body["coverage"], "exclusion": body["exclusion"],
            "excluded_codes": _codes(excluded, "SELECTED") if excluded else []}


def preview(employee, scope, approved, prior, body, *, manual):
    coverage = resolve_coverage(scope, approved, prior)
    if manual:
        content = manual_content(body)
    else:
        try:
            content = read_standard_file(body, scope, sample=False, coverage=coverage)
        except StandardFileError:
            # A workbook downloaded before first confirmation has an editable brand row.
            # Accept that original layout only if the selected brand still matches below.
            if approved != "UNCONFIRMED" or not prior:
                raise
            content = read_standard_file(body, scope, sample=False, coverage=approved)
    chosen = content.pop("coverage", coverage)
    require(coverage in (chosen, "UNCONFIRMED"))
    stream = prior["binding"] if prior else binding(employee, scope, chosen)
    _validate(content, stream["activity"])
    standard = content["standard"]
    require(len(standard["codes"]) <= 50000 and len(standard["tiers"]) <= 100)
    require(all(len(tier[key]) <= 64 for tier in standard["tiers"] for key in ("value", "threshold")))
    payload = {"binding": stream, "content": content}
    checksum = digest(payload)
    version = prior["version"] + int(prior["standard_sha256"] != checksum) if prior else 1
    record = Activity.record({**payload, "state": "PREVIEW", "version": version,
                              "standard_sha256": checksum, "confirmed_at": None})
    return {**payload, "record": record}
