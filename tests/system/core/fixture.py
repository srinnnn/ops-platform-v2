"""Prepare an isolated Core system-test fixture. No secrets are printed."""

from argparse import ArgumentParser
from base64 import b64encode
from contextlib import closing
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import secrets
import sqlite3

EMPLOYEE = "system-fixture-employee"

# P1 checks Core permissions and task isolation with a synthetic read-only application.
SCOPES = {
    "P1": ("p1-local-fixture-brand", "p1-local-fixture-app", ("view",)),
    "P2": ("p2-local-fixture-brand", "p2-local-fixture-app", ("view", "workbench.post")),
    "P3": ("p3-local-fixture-brand", "p3-local-fixture-app", ("view",)),
    "P4": ("p4-local-fixture-brand", "p4-local-fixture-app", ("view", "execute", "file.upload", "file.download")),
}


def hash_text(value):
    return sha256(value.encode("utf-8")).hexdigest()


def private_write(path, text):
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="utf-8", newline="\n") as file:
        file.write(text + "\n")


def json_file(path, value):
    private_write(path, json.dumps(value, ensure_ascii=False, indent=2))


# Fixed fixture registration only. No store or credential is inferred from a request.
REVIEW_PROFILES = json.dumps([{
    "Role": "legacy", "BrandID": "7" * 32, "ApplicationID": "p4-legacy-review",
    "ShopID": "legacy-shop", "Label": "Legacy", "VerifierRef": "fixture-p4-workspace",
    "Environment": "OPS_CORE_TASK_WORKSPACE_LEGACY_SECRET_SHA256", "Code": "LEGACY",
}], separators=(",", ":"))


def env_file(path, values):
    # Docker --env-file gets literal one-line ASCII values only.
    if any(not re.fullmatch(r"[A-Za-z0-9_./:=+-]+", value)
           and (key, value) != ("OPS_CORE_REVIEW_PROFILES", REVIEW_PROFILES)
           for key, value in values.items()):
        raise ValueError("unsafe fixture environment value")
    private_write(path, "\n".join(f"{key}={value}" for key, value in values.items()))


def prepare(args, root):
    if args.public_origin != "https://localhost:18443":
        raise ValueError("fixture only allows the reserved local HTTPS origin")
    if not re.fullmatch(r"[0-9a-f]{40}", args.source_sha):
        raise ValueError("fixture requires the exact Core image source SHA")
    runtime = args.runtime_root
    if runtime not in ("/fixture", str(root)):
        raise ValueError("runtime root must be the dedicated fixture mount or its local path")
    functions_file = args.functions_env
    if functions_file is not None and functions_file.resolve() != root.parent / "functions.env":
        raise ValueError("Functions environment must stay in the fixture parent")
    root.mkdir(mode=0o700)
    (root / "storage").mkdir(mode=0o700)
    workload, p4 = (secrets.token_urlsafe(32) for _ in range(2))
    if workload == p4:
        raise ValueError("fixture requires independent synthetic workload credentials")
    refs = {
        "fixture-ha-sign": "OPS_CORE_SIGNING_KEY_V1",
        "fixture-ha-encrypt": "OPS_CORE_ENCRYPTION_KEY_V1",
        "fixture-shared-sign": "OPS_CORE_SHARED_TASK_KEY_V1",
        "fixture-workload": "OPS_CORE_BUSINESS_WORKLOAD_SECRET_SHA256",
        "fixture-p4-workspace": "OPS_CORE_P4_LEGACY_WORKSPACE_SECRET_SHA256",
    }
    db_path = runtime.rstrip("/\\") + "/core.sqlite3"
    storage = runtime.rstrip("/\\") + "/storage"
    if runtime != "/fixture":
        db_path, storage = str(root / "core.sqlite3"), str(root / "storage")
    database_fingerprint = hash_text(json.dumps(["sqlite", db_path], separators=(",", ":")))
    config = {
        "mode": "test",
        "enable_local_adapters": False,
        "database_driver": "sqlite",
        "database_dsn": db_path,
        "storage_root": storage,
        "shared_nas_root": storage,
        "public_origin": args.public_origin,
        "ha": {
            "replicas": 2,
            "cluster_id": "system-test-core",
            "config_version": "system-test-1",
            "source_version": args.source_sha,
            "signing_secret_ref": "fixture-ha-sign",
            "encryption_secret_ref": "fixture-ha-encrypt",
            "shared_storage_id": "system-test-local",
            "expected_database_fingerprint": database_fingerprint,
        },
        "secret_provider": {"type": "bee-env", "bindings": refs},
        "shared_workload": {
            "service_id": "system-test-functions",
            "verifier_ref": "fixture-workload",
            "signing_key_ref": "fixture-shared-sign",
            "workspace_verifier_ref": "fixture-p4-workspace",
        },
    }
    json_file(root / "core.json", config)
    env_file(root / "core.env", {
        "OPS_CORE_REVIEW_PROFILES": REVIEW_PROFILES,
        refs["fixture-ha-sign"]: b64encode(secrets.token_bytes(32)).decode("ascii"),
        refs["fixture-ha-encrypt"]: b64encode(secrets.token_bytes(32)).decode("ascii"),
        refs["fixture-shared-sign"]: b64encode(secrets.token_bytes(32)).decode("ascii"),
        refs["fixture-workload"]: hash_text(workload),
        refs["fixture-p4-workspace"]: hash_text(p4),
    })
    if functions_file is not None:
        env_file(functions_file.resolve(), {
            "OPS_INTEGRATION_PUBLIC_ORIGIN": args.public_origin,
            "OPS_INTEGRATION_CORE_ORIGIN": "http://127.0.0.1:8000",
            "OPS_INTEGRATION_P4_BRAND_ID": SCOPES["P4"][0],
            "P2_CORE_BRAND_CODE": "FIXTURE",
            "P2_CORE_BRAND_ID": SCOPES["P2"][0],
            "P2_CORE_APPLICATION_ID": SCOPES["P2"][1],
            "P2_CORE_READ_ACTION": "view",
            "P2_CORE_POST_ACTION": "workbench.post",
        })


def insert_session(db, employee, expiry):
    session, csrf = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
    db.execute(
        "INSERT INTO login_sessions(session_hash, employee_id, csrf_hash, token_ref, expires_at, active, revoked) "
        "VALUES (?, ?, ?, 'system-test-oidc-not-used', ?, 1, 0)",
        (hash_text(session), employee, hash_text(csrf), expiry.isoformat()),
    )
    return f"__Host-ops-core-session={session}; __Host-ops-core-csrf={csrf}", csrf


def seed(root):
    required = ("core.json", "core.env", "core.sqlite3", "migrated")
    if any(not (root / name).is_file() or (root / name).is_symlink() for name in required):
        raise ValueError("fixture migration or configuration is missing")
    if (root / "seeded").exists() or (root / "client.json").exists():
        raise ValueError("fixture already seeded")
    config = json.loads((root / "core.json").read_text(encoding="utf-8"))
    path = root / "core.sqlite3"
    ha = config.get("ha", {})
    if (
        config.get("mode") != "test"
        or config.get("database_driver") != "sqlite"
        or config.get("database_dsn") not in ("/fixture/core.sqlite3", str(path))
        or config.get("public_origin") != "https://localhost:18443"
        or ha.get("cluster_id") != "system-test-core"
        or ha.get("config_version") != "system-test-1"
    ):
        raise ValueError("fixture only accepts isolated Core SQLite test mode")
    now = datetime.now(timezone.utc)
    with closing(sqlite3.connect(path.as_uri() + "?mode=rw", uri=True, timeout=5)) as db, db:
        if db.execute("SELECT COUNT(*) FROM employees").fetchone() != (0,):
            raise ValueError("unexpected employee data in fresh fixture")
        migrations = {row[0] for row in db.execute("SELECT version FROM schema_migrations")}
        if not {"0001_core_go", "0008_audit_dashboard", "0010_service_task_bindings", "0011_service_task_workspaces",
                "0016_grant_validity_start", "0017_brand_membership_confirmation"} <= migrations:
            raise ValueError("fixture migrations are incomplete")
        if db.execute("SELECT COUNT(*) FROM ha_contracts WHERE id = 'core' AND source_version = ?",
                      (ha["source_version"],)).fetchone() != (1,):
            raise ValueError("fixture HA enrollment not registered")
        db.execute("INSERT INTO employees(id, name, status, superadmin, revision) VALUES (?, ?, 'ACTIVE', 0, 1)",
                   (EMPLOYEE, "Synthetic system test employee"))
        for brand_id in sorted({item[0] for item in SCOPES.values()}):
            db.execute("INSERT INTO brands(id, name, status, epoch, revision, aliases, verification_status) "
                       "VALUES (?, ?, 'ACTIVE', 1, 1, '[]', 'OWNER_CONFIRMED')",
                       (brand_id, "Synthetic " + brand_id))
            db.execute("INSERT INTO brand_memberships(employee_id, brand_id, epoch, active, confirmed, revision) "
                       "VALUES (?, ?, 1, 1, 1, 1)", (EMPLOYEE, brand_id))
        starts_at = (now - timedelta(minutes=1)).isoformat()
        for module, (brand_id, app, actions) in SCOPES.items():
            db.execute("INSERT INTO applications(id, module_id, name, actions, active, revision) "
                       "VALUES (?, ?, ?, ?, 1, 1)", (app, module, "Synthetic " + module, json.dumps(actions)))
            db.execute("INSERT INTO brand_applications(brand_id, application_id, active, revision) "
                       "VALUES (?, ?, 1, 1)", (brand_id, app))
            db.execute("INSERT INTO module_memberships(employee_id, brand_id, module_id, epoch, active, confirmed, revision) "
                       "VALUES (?, ?, ?, 1, 1, 1, 1)", (EMPLOYEE, brand_id, module))
            db.execute("INSERT INTO grants(id, employee_id, brand_id, epoch, module_id, application_id, actions, "
                       "starts_at, status, reason, granted_by, revision) "
                       "VALUES (?, ?, ?, 1, ?, ?, ?, ?, 'ACTIVE', 'synthetic system fixture', 'fixture', 1)",
                       ("fixture-" + module, EMPLOYEE, brand_id, module, app, json.dumps(actions), starts_at))
        # Terminal rows exercise platform filtering without making any work dispatchable.
        for module, source in (("P1", "ops-p1-data"), ("P2", "ops-p2-image")):
            brand_id, app, _ = SCOPES[module]
            envelope = json.dumps({"task_id": "fixture-task-" + module, "application_id": app})
            db.execute("INSERT INTO executions(id, employee_id, source_application, brand_id, envelope, state, "
                       "revision, created_at, expires_at) VALUES (?, ?, ?, ?, ?, 'CANCELLED', 1, ?, ?)",
                       ("fixture-execution-" + module, EMPLOYEE, source, brand_id, envelope,
                        now.isoformat(), (now + timedelta(minutes=1)).isoformat()))
        cookie, csrf = insert_session(db, EMPLOYEE, now + timedelta(hours=1))
        expired, _ = insert_session(db, EMPLOYEE, now - timedelta(hours=1))

    json_file(root / "client.json", {
        "employee_id": EMPLOYEE,
        "cookie": cookie,
        "csrf": csrf,
        "expired_cookie": expired,
        "public_origin": config["public_origin"],
        "scopes": {
            key: {"brand_id": brand, "application_id": app, "actions": actions}
            for key, (brand, app, actions) in SCOPES.items()
        },
    })
    private_write(root / "seeded", "ready")


def main():
    parser = ArgumentParser(description=__doc__)
    ops = parser.add_subparsers(dest="command", required=True)
    p = ops.add_parser("prepare")
    p.add_argument("--root", type=Path, required=True)
    p.add_argument("--public-origin", required=True)
    p.add_argument("--source-sha", required=True)
    p.add_argument("--runtime-root", default="/fixture")
    p.add_argument("--functions-env", type=Path)
    p = ops.add_parser("seed")
    p.add_argument("--root", type=Path, required=True)
    args = parser.parse_args()
    root = args.root.resolve()
    runner = os.environ.get("RUNNER_TEMP")
    if runner and Path(runner).resolve() not in root.parents:
        parser.error("fixture root must be below RUNNER_TEMP")
    if not root.parent.is_dir() or args.root.is_symlink():
        parser.error("fixture root must use an existing isolated parent")
    try:
        if args.command == "prepare":
            prepare(args, root)
        else:
            seed(root)
    except (ValueError, OSError, KeyError, sqlite3.Error):
        parser.exit(1, "Core fixture preparation failed\n" if args.command == "prepare" else "Core fixture seed failed\n")
    print("Core fixture ready")


if __name__ == "__main__":
    main()
