"""Validate the base platform settings of a company-supplied nonsecret profile."""
import json
import sys


APPLICATION = "p4-anf-hco-review"
REVIEW_SCOPES = [
    {"brand_id": "e4df136a99874a164cf5910e8f8921c9", "application_id": APPLICATION},
    {"brand_id": "ac21743329a6a4f80f7be4438c19c5ef", "application_id": APPLICATION},
]
WORKSPACE_SCOPES = [
    dict(REVIEW_SCOPES[0], module_id="P4", verifier_ref="bee-pilot-anf"),
    dict(REVIEW_SCOPES[1], module_id="P4", verifier_ref="bee-pilot-hco"),
]
WORKLOAD_REFERENCES = {
    "bee-biore-task-v1": "OPS_CORE_SHARED_TASK_KEY_V1",
    "bee-biore-verifier-v1": "OPS_CORE_BUSINESS_WORKLOAD_SECRET_SHA256",
    "bee-pilot-anf": "OPS_CORE_TASK_WORKSPACE_ANF_SECRET_SHA256",
    "bee-pilot-hco": "OPS_CORE_TASK_WORKSPACE_HCO_SECRET_SHA256",
}


# Keep released scopes AF/HCO-only for every enrollment profile.
ENROLLED_REVIEW_SCOPES = REVIEW_SCOPES + [
    {"brand_id": "b3fcfcc319ba669fae2a92780cc62601", "application_id": "p4-bape-price-verification"},
    {"brand_id": "842552234f8c9496f6c55ba2359ae221", "application_id": "p4-rapido-review"},
    {"brand_id": "44fb5b8cf9f4700a8ca57bd06605377e", "application_id": "p4-columbia-review"},
]
ENROLLED_WORKSPACE_SCOPES = WORKSPACE_SCOPES + [
    dict(scope, module_id="P4", verifier_ref=ref) for scope, ref in zip(
        ENROLLED_REVIEW_SCOPES[2:], ("bee-bape-workspace", "bee-rapido-workspace", "bee-columbia-workspace"))
]
ENROLLED_REFERENCES = {
    "bee-bape-workspace": "OPS_CORE_TASK_WORKSPACE_BAPE_SECRET_SHA256",
    "bee-rapido-workspace": "OPS_CORE_TASK_WORKSPACE_RAPIDO_SECRET_SHA256",
    "bee-columbia-workspace": "OPS_CORE_TASK_WORKSPACE_COLUMBIA_SECRET_SHA256",
}


RITUALS_SCOPE = {"brand_id": "6fda585d42e1e842fcdc26a34888c3be", "application_id": "rituals-price-audit"}
RITUALS_REF = "bee-rituals-workspace"
RITUALS_WORKSPACES = ENROLLED_WORKSPACE_SCOPES + [dict(RITUALS_SCOPE, module_id="P4", verifier_ref=RITUALS_REF)]


def exact_scopes(value, expected):
    # Order is immaterial, but omitted, extra, duplicated or extended rows are not.
    return (type(value) is list and len(value) == len(expected)
            and all(type(row) is dict and row in expected for row in value)
            and all(value.count(row) == 1 for row in expected))


def af_hco_review_profile(config):
    workload = config.get("shared_workload")
    enrolled = type(workload) is dict and exact_scopes(workload.get("workspace_scopes"), ENROLLED_WORKSPACE_SCOPES)
    scopes = ENROLLED_REVIEW_SCOPES if enrolled else REVIEW_SCOPES
    workspaces = ENROLLED_WORKSPACE_SCOPES if enrolled else WORKSPACE_SCOPES
    rituals = type(workload) is dict and workload.get("workspace_scopes") == RITUALS_WORKSPACES
    if rituals:
        scopes = ENROLLED_REVIEW_SCOPES + [RITUALS_SCOPE]
        workspaces = RITUALS_WORKSPACES
        if workload.get("review_pilots") != scopes or config.get("portable_review_closure_scopes") != scopes:
            return False
    if (type(workload) is not dict or set(workload) != {
            "service_id", "verifier_ref", "signing_key_ref", "review_pilots", "workspace_scopes"}
            or workload.get("service_id") != "ops-business-shared-sit"
            or workload.get("verifier_ref") != "bee-biore-verifier-v1"
            or workload.get("signing_key_ref") != "bee-biore-task-v1"
            or config.get("portable_review_sessions") is not True
            or not exact_scopes(workload.get("review_pilots"), scopes)
            or not exact_scopes(workload.get("workspace_scopes"), workspaces)
            or not exact_scopes(config.get("released_review_scopes"), REVIEW_SCOPES)
            or not exact_scopes(config.get("portable_review_closure_scopes"), scopes)):
        return False
    provider = config.get("secret_provider")
    if type(provider) is not dict or provider.get("type") != "bee-env":
        return False
    bindings = provider.get("bindings")
    if type(bindings) is not dict:
        return False
    references = dict(WORKLOAD_REFERENCES)
    if rituals:
        references[RITUALS_REF] = "OPS_CORE_TASK_WORKSPACE_RITUALS_SECRET_SHA256"
    elif RITUALS_REF in bindings:
        return False
    if enrolled or rituals:
        references.update(ENROLLED_REFERENCES)
    elif any(ref in bindings for ref in ENROLLED_REFERENCES):
        return False
    for ref, name in references.items():
        if bindings.get(ref) != name or list(bindings.values()).count(name) != 1:
            return False
    # Preserve unrelated base bindings; do not admit other historical workload keys.
    for ref, name in bindings.items():
        if not isinstance(name, str):
            return False
        if (name.startswith(("OPS_CORE_SHARED_TASK_KEY_", "OPS_CORE_TASK_WORKSPACE_"))
                or name in ("OPS_CORE_BUSINESS_WORKLOAD_SECRET_SHA256",
                            "OPS_CORE_P4_BIORE_WORKSPACE_SECRET_SHA256")):
            if references.get(ref) != name:
                return False
    return True


try:
    with open(sys.argv[1], encoding="utf-8") as source:
        config = json.load(source)
except (OSError, ValueError, IndexError):
    sys.exit("Company Core profile cannot be read as JSON")
if not isinstance(config, dict) or config.get("operation_receipts") is not True:
    sys.exit("Company Core profile must explicitly enable operation_receipts for the base Portal")
uploads = config.get("operation_receipt_uploads")
if uploads is not True:
    sys.exit("Company Core profile must explicitly enable operation_receipt_uploads for the base Portal")
historical = (
    "shared_workload", "portable_review_sessions", "portable_review_closure_scopes",
    "released_review_scopes",
)
if (config.get("task_dashboard") or config.get("anta_image_brand_id")
        or (any(config.get(field) for field in historical) and not af_hco_review_profile(config))):
    sys.exit("Company Core base profile must disable historical Functions integrations")
print("operation_receipts=true")
print("operation_receipt_uploads=true")
