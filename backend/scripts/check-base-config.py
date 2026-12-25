"""Check the public Core profile before it is copied into a release image."""
import json
import re
import sys


# This is the build boundary, not the runtime authorization policy. The image
# can bind platform services but cannot ship an embedded business enrollment.
PUBLIC_FIELDS = frozenset("""
    mode database_driver database_dsn database_secret_ref storage_root
    shared_nas_root public_origin bee_public_origin_env oidc_issuer
    oidc_client_id oidc_secret_ref oidc_redirect_uri post_logout_redirect_uri
    session_ttl_seconds max_file_bytes lease_seconds heartbeat_timeout_seconds
    enable_local_adapters operation_receipts operation_receipt_uploads
    uac_domain_account_mapping uac_domain_account_active_key
    uac_domain_account_key_refs uac_domain_account_operators
    brand_master_operators field_dictionary field_dictionary_operators
    secret_provider logging ha source_version employee_device_bindings
    task_notifications audit_dashboard human_effort_view runtime_metrics_views
    runtime_alerts_view business_outcome_trend_view task_notification_directory_view
    employee_task_evidence_view domain_observations_view business_exceptions_view
    employee_activity_view business_outcomes_view
""".split())
DISABLED_OBJECTS = ("task_dashboard", "shared_workload", "historical_review_access", "platform_validation")
EMPTY_SCOPES = ("portable_review_closure_scopes", "released_review_scopes", "review_acceptance_tasks")
PUBLIC_BINDING = re.compile(
    r"OPS_CORE_(?:DB_PASSWORD|OIDC_CLIENT_SECRET|TASK_NOTIFICATION_APP_SECRET|"
    r"(?:SIGNING|ENCRYPTION|DOMAIN_HMAC|AUDIT_CURSOR)_KEY_V[1-9][0-9]{0,3})"
)


def unique_fields(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate field")
        result[key] = value
    return result


def public_profile(config):
    allowed = PUBLIC_FIELDS.union(DISABLED_OBJECTS, EMPTY_SCOPES, {"portable_review_sessions"})
    if set(config) - allowed or any(config.get(key) is not None for key in DISABLED_OBJECTS):
        return False
    if config.get("portable_review_sessions", False) is not False:
        return False
    if any(config.get(key) not in (None, []) for key in EMPTY_SCOPES):
        return False
    provider = config.get("secret_provider")
    if provider is None:
        return True
    if (not isinstance(provider, dict) or set(provider) != {"type", "bindings"}
            or provider["type"] != "bee-env" or not isinstance(provider["bindings"], dict)):
        return False
    names = list(provider["bindings"].values())
    return (all(isinstance(name, str) and PUBLIC_BINDING.fullmatch(name) for name in names)
            and len(set(names)) == len(names))


try:
    with open(sys.argv[1], encoding="utf-8") as source:
        config = json.load(source, object_pairs_hook=unique_fields)
except (OSError, ValueError, IndexError):
    sys.exit("Company Core profile cannot be read as JSON")
if not isinstance(config, dict) or config.get("operation_receipts") is not True:
    sys.exit("Company Core profile must explicitly enable operation_receipts for the base Portal")
if config.get("operation_receipt_uploads") is not True:
    sys.exit("Company Core profile must explicitly enable operation_receipt_uploads for the base Portal")
if not public_profile(config):
    sys.exit("Company Core base profile must disable historical Functions integrations")
print("operation_receipts=true")
print("operation_receipt_uploads=true")
