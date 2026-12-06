"""Validate the base platform settings of a company-supplied nonsecret profile."""
import json
import sys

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
    "task_dashboard", "anta_image_brand_id",
)
if any(config.get(field) for field in historical):
    sys.exit("Company Core base profile must disable historical Functions integrations")
print("operation_receipts=true")
print("operation_receipt_uploads=true")
