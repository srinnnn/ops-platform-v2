"""Exercise the installed Core binary against a fresh loopback PostgreSQL cluster."""
import argparse
import base64
import hashlib
import hmac
import json
import os
import secrets
import socket
import subprocess as sp
import tempfile
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--core", required=True, type=Path)
parser.add_argument("--admin-upgrade-core", type=Path, help="Next build for the SIT first-admin transition")
parser.add_argument("--renew-core", type=Path, help="Subsequent build for a source-only SIT release")
parser.add_argument("--pg-bin", required=True, type=Path)
parser.add_argument("--result", required=True, type=Path)
parser.add_argument("--initialize-brands", action="store_true", help="Include the authorized brand import in the SIT renewal")
args = parser.parse_args()
if args.initialize_brands and not args.renew_core:
    parser.error("--initialize-brands requires --renew-core")
if args.renew_core and not args.admin_upgrade_core:
    parser.error("--renew-core requires --admin-upgrade-core")
binary = args.core.resolve(strict=True)
pg = args.pg_bin.resolve(strict=True)
repo = Path(__file__).resolve().parents[1]
env = {k: v for k, v in os.environ.items() if not k.upper().startswith(("PG", "OPS_CORE_"))}
sha = sp.check_output([binary, "-command", "version"], env=env, text=True).strip().split("=")[-1]
with binary.open("rb") as stream:
    evidence = {"source": sha, "binary_sha256": hashlib.file_digest(stream, "sha256").hexdigest()}
def freeport():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]

def run(args, **options):
    return sp.run(args, env=env, cwd=work, text=True, encoding="utf-8", errors="replace",
                  capture_output=True, timeout=50, **options)

def checked(args):
    result = run(args)
    if result.returncode:
        raise RuntimeError(f"{Path(args[0]).name} failed: {result.stderr[-400:]}")
    return result.stdout.strip()

port = freeport()
base = [pg / ("psql.exe" if os.name == "nt" else "psql"), "-X", "-w", "-qAt", "-v", "ON_ERROR_STOP=1", "-h", "127.0.0.1", "-p", str(port)]
db = "local_core_fixture"
temp = tempfile.TemporaryDirectory(prefix="ops-core-loopback-")
work = Path(temp.name)
cluster = work / "pgdata"
admin_password = secrets.token_hex(24)
env["PGPASSWORD"] = admin_password
started = False
processes = []

def sql(query):
    return checked([*base, "-U", "fixture_core", "-d", db, "-c", query])

def cli(command, *more):
    return [binary, "-config", work / "config.json", "-command", command, *more]

def serve(command="bee-start"):
    p = freeport()
    proc = sp.Popen(cli(command, "-listen", f"127.0.0.1:{p}"), env=env, cwd=work,
                    stdout=sp.PIPE, stderr=sp.PIPE)
    processes.append(proc)
    local = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    for _ in range(100):
        if proc.poll() is not None:
            raise RuntimeError("serve exited: " + proc.stderr.read().decode(errors="replace")[:100])
        try:
            with local.open(f"http://127.0.0.1:{p}/customize_health", timeout=.5) as resp:
                if resp.status == 200:
                    return proc, resp.status
        except OSError:
            pass
        time.sleep(.05)
    raise RuntimeError("readiness timed out")

try:
    pwfile = work / "pg-password"
    pwfile.write_text(admin_password)
    checked([pg / ("initdb.exe" if os.name == "nt" else "initdb"), "-D", cluster, "-U", "fixture_admin", "-E", "UTF8", "--locale=C",
             "--auth=scram-sha-256", f"--pwfile={pwfile}"])
    pwfile.unlink()
    sp.run([pg / ("pg_ctl.exe" if os.name == "nt" else "pg_ctl"), "-D", cluster, "-l", work / "pg.log", "-o", f"-h 127.0.0.1 -p {port}", "-w", "start"],
           cwd=work, env=env, stdin=sp.DEVNULL, stdout=sp.DEVNULL, stderr=sp.DEVNULL, check=True, timeout=45)
    started = True
    pw = secrets.token_hex(24)
    setup = run([*base, "-U", "fixture_admin", "-d", "postgres", "-f", "-"],
                input=f"CREATE ROLE fixture_core LOGIN PASSWORD '{pw}';\nCREATE DATABASE {db} OWNER fixture_core;")
    assert setup.returncode == 0, "fixture provisioning failed"
    env["PGPASSWORD"] = env["OPS_CORE_DB_PASSWORD"] = pw
    cfg = json.loads((repo / "config/bee-sit.json").read_text(encoding="utf-8"))
    for key in cfg["secret_provider"]["bindings"].values():
        if key != "OPS_CORE_DB_PASSWORD":
            env[key] = base64.b64encode(secrets.token_bytes(32)).decode()
    dsn = f"postgres://fixture_core@127.0.0.1:{port}/{db}?sslmode=disable"
    origin = "https://portal.fixture.invalid"
    cfg.update(mode="test", database_dsn=dsn, storage_root=str(work / "files"), public_origin=origin,
               oidc_issuer="https://issuer.fixture.invalid", oidc_client_id="fixture", oidc_redirect_uri=origin+"/api/core/v1/auth/callback",
               post_logout_redirect_uri=origin+"/")
    cfg.pop("logging")
    cfg.pop("bee_public_origin_env")
    cfg["ha"].update(source_version=sha, expected_database_fingerprint=hashlib.sha256(
        json.dumps(["postgres", dsn], separators=(",", ":")).encode()).hexdigest())
    (work / "config.json").write_text(json.dumps(cfg), encoding="utf-8")
    evidence["postgres_version"] = sql("show server_version")
    tables = "select count(*) from information_schema.tables where table_schema='public'"
    failure = run(cli("serve", "-listen", f"127.0.0.1:{freeport()}"))
    assert failure.returncode == 1 and "APPLICATION_CONFIGURATION_INVALID" in failure.stderr, failure.stderr
    assert sql(tables) == "0"
    evidence["empty_serve"] = {"exit":1, "stderr":"APPLICATION_CONFIGURATION_INVALID","tables_after":0}
    def expect_failure(command, expected):
        result = run(cli(command, "-listen", f"127.0.0.1:{freeport()}"))
        assert result.returncode == 1 and expected in result.stderr, (result.returncode, result.stderr)
    mark = sha + "@" + cfg["ha"]["expected_database_fingerprint"] + "@" + time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + 900))
    expect_failure("bee-start", "APPLICATION_CONFIGURATION_INVALID")
    env["OPS_CORE_SIT_FIRST_INIT"] = mark
    expect_failure("serve", "APPLICATION_CONFIGURATION_INVALID")
    assert sql(tables) == "0"
    sql("create table local_partial(id integer)")
    expect_failure("bee-start","FIRST_INIT_EXISTING_SCHEMA_REQUIRES_REVIEW")
    assert sql(tables) == "1"
    sql("drop table local_partial")
    def admin_sql(query):
        result = sp.run([*base, "-U", "fixture_admin", "-d",db,"-c",query],env=dict(env,PGPASSWORD=admin_password), capture_output=True)
        assert result.returncode == 0, result.stderr
    admin_sql("""create schema injection; create function injection.break_migration() returns event_trigger language plpgsql as $$
        begin if exists(select 1 from pg_event_trigger_ddl_commands() where object_identity = 'public.ha_contracts') then
        raise exception 'synthetic fault'; end if; end $$;
        create event trigger inject_midway on ddl_command_end execute function injection.break_migration()""")
    expect_failure("bee-start","FIRST_INIT_MIGRATION_FAILED")
    assert sql(tables) == "0"
    admin_sql("drop event trigger inject_midway")
    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(lambda _: serve(), range(2)))
    for proc, _ in results:
        proc.terminate()
    outcomes = sorted(proc.communicate(timeout=10)[0].decode().strip() for proc, _ in results)
    assert outcomes == ["FIRST_INIT_ALREADY_COMPLETE","FIRST_INIT_APPLIED"], outcomes
    evidence.update(concurrent_receipts=outcomes, synthetic_mid_migration_rollback=True, partial_schema_rejected=True)
    versions = sql("select version from schema_migrations order by version").splitlines()
    assert [v[:4] for v in versions] == [f"{n:04}" for n in range(1,9)], versions
    evidence.update(versions=versions)
    snapshot_query = """select version || '/' || xmin::text from schema_migrations union all
        select id || '/' || xmin::text from ha_contracts order by 1"""
    initial = sql(snapshot_query)
    assert sql("select count(*) from ha_contracts where id='core'") == "1"
    env.pop("OPS_CORE_SIT_FIRST_INIT")
    _, restart_code = serve()
    assert sql(snapshot_query) == initial
    evidence.update(concurrent_readiness=[status for _, status in results], restarted_readiness=restart_code,
                    migration_and_contract_rows_unchanged=True, contract_rows=1)
    sql("update ha_contracts set config_digest='local-mismatch'")
    env["OPS_CORE_SIT_FIRST_INIT"]=mark
    expect_failure("bee-start","FIRST_INIT_EXISTING_CONTRACT_REQUIRES_REVIEW")
    assert sql("select config_digest from ha_contracts where id='core'") == "local-mismatch"
    sql("delete from ha_contracts")
    expect_failure("bee-start","FIRST_INIT_EXISTING_CONTRACT_REQUIRES_REVIEW")
    assert sql("select count(*) from ha_contracts") == "0"
    evidence.update(missing_and_mismatched_contract_preserved=True)
    if args.admin_upgrade_core:
        # Restore the previous binary's genuine enrollment after the negative tests.
        env.pop("OPS_CORE_SIT_FIRST_INIT")
        checked(cli("register-ha-contract"))
        binary = args.admin_upgrade_core.resolve(strict=True)
        next_sha = checked([binary, "-command", "version"]).split("=")[-1]
        cfg["ha"]["source_version"] = next_sha
        (work / "config.json").write_text(json.dumps(cfg), encoding="utf-8")
        marker = "|".join([mark.replace(sha + "@", next_sha + "@", 1), sha,
                           "jm000001", "jm000001", "Fixture User"])
        env["OPS_CORE_SIT_FIRST_ADMIN"] = marker
        expect_failure("serve", "APPLICATION_CONFIGURATION_INVALID")
        env["OPS_CORE_SIT_FIRST_ADMIN"] = marker.replace("|" + sha + "|", "|" + "f" * 40 + "|")
        expect_failure("bee-start", "FIRST_ADMIN_CONTRACT_MISMATCH")
        env["OPS_CORE_SIT_FIRST_ADMIN"] = marker
        sql("insert into employees(id,name,status,superadmin,revision) values ('existing','fixture','ACTIVE',false,1)")
        expect_failure("bee-start", "FIRST_ADMIN_EXISTING_STATE_REQUIRES_REVIEW")
        sql("delete from employees where id='existing'")
        admin_sql("""create function injection.fail_admin() returns trigger language plpgsql as $$
            begin raise exception 'synthetic enrollment failure'; end $$;
            create trigger inject_admin before insert on audit_events for each row execute function injection.fail_admin()""")
        expect_failure("bee-start", "FIRST_ADMIN_TRANSACTION_FAILED")
        assert sql("select completed from bootstrap_gates where id=1") == "f"
        assert sql("select source_version from ha_contracts where id='core'") == sha
        assert sql("select count(*) from employees") == sql("select count(*) from uac_domain_accounts") == "0"
        admin_sql("drop trigger inject_admin on audit_events")
        with ThreadPoolExecutor(2) as pool:
            upgraded = list(pool.map(lambda _: serve(), range(2)))
        for proc, _ in upgraded:
            proc.terminate()
        receipts = sorted(proc.communicate(timeout=10)[0].decode().strip() for proc, _ in upgraded)
        assert receipts == ["FIRST_ADMIN_ALREADY_ENROLLED", "FIRST_ADMIN_ENROLLED"], receipts
        assert sql("select id,status,superadmin from employees") == "jm000001|ACTIVE|t"
        assert sql("select count(*) from identity_mappings") == "0"
        message = json.dumps(["ops-core:uac-domain-account:hmac-sha256:v1", "v1", cfg["oidc_issuer"],
                              cfg["oidc_client_id"], "jm000001"], separators=(",", ":")).encode()
        key = base64.b64decode(env["OPS_CORE_DOMAIN_HMAC_KEY_V1"])
        assert sql("select account_key from uac_domain_accounts") == hmac.new(key, message, hashlib.sha256).hexdigest()
        assert sql("select count(*) from audit_events where action='identity.first_admin.enroll'") == "1"
        assert sql("select completed from bootstrap_gates where id=1") == "t"
        assert sql("select source_version from ha_contracts where id='core'") == next_sha
        env["OPS_CORE_SIT_FIRST_ADMIN"] = marker.replace("jm000001","jm000002")
        expect_failure("bee-start", "FIRST_ADMIN_EXISTING_STATE_REQUIRES_REVIEW")
        env.pop("OPS_CORE_SIT_FIRST_ADMIN")
        _, ready_after_upgrade = serve()
        evidence.update(admin_upgrade_source=next_sha, admin_receipts=receipts, audit_rollback=True,
                        domain_registration_verified=True, subject_mappings_before_login=0,
                        conflicting_employee_rejected=True, admin_restart_readiness=ready_after_upgrade)
        if args.renew_core:
            # Observe the actual enrolled state, including row versions, across the release.
            def enrollment_snapshot():
                return [sql(f"select xmin::text, row_to_json(t)::text from {table} t order by 2")
                        for table in ("employees", "uac_domain_accounts", "identity_mappings",
                                      "bootstrap_gates", "schema_migrations")]

            before = enrollment_snapshot()
            binary = args.renew_core.resolve(strict=True)
            renew_sha = checked([binary, "-command", "version"]).split("=")[-1]
            cfg["ha"]["source_version"] = renew_sha
            (work / "config.json").write_text(json.dumps(cfg), encoding="utf-8")
            renew_marker = mark.replace(sha + "@", renew_sha + "@", 1) + "|" + next_sha
            env["OPS_CORE_SIT_SOURCE_RENEW"] = renew_marker
            expect_failure("serve", "APPLICATION_CONFIGURATION_INVALID")
            source_query = "select source_version from ha_contracts where id='core'"
            assert sql(source_query) == next_sha
            env["OPS_CORE_SIT_SOURCE_RENEW"] = renew_marker[:-40] + "f" * 40
            invalid = run(cli("bee-start", "-listen", f"127.0.0.1:{freeport()}"))
            assert invalid.returncode and sql(source_query) == next_sha
            if args.initialize_brands:
                assert sql("select count(*) from brands") == "0"
                authorization = renew_marker + "|jm000001"
                env["OPS_CORE_SIT_SOURCE_RENEW"] = renew_marker + "|jm000002"
                expect_failure("bee-start", "PERMISSION_DENIED")
                assert sql(source_query) == next_sha and sql("select count(*) from brands") == "0"
                sql("""insert into brands(id,name,status,epoch,revision,aliases,verification_status)
                    values ('fixture_conflict','Fixture conflict','ACTIVE',1,1,'["Nike"]','VERIFIED')""")
                env["OPS_CORE_SIT_SOURCE_RENEW"] = authorization
                expect_failure("bee-start", "BRAND_INITIALIZATION_CONFLICT")
                assert sql(source_query) == next_sha and sql("select count(*) from brands") == "1"
                assert sql("select count(*) from idempotency_records") == "0"
                sql("delete from brands where id='fixture_conflict'")
                sql("""insert into brands(id,name,status,epoch,revision,aliases,verification_status)
                    values ('fixture_existing','Rituals','ACTIVE',1,1,'[]','PENDING')""")
                admin_sql("""create function injection.fail_renewal() returns trigger language plpgsql as $$
                    begin
                        if new.action = 'deployment.source.renew' then
                            raise exception 'synthetic renewal failure';
                        end if;
                        return new;
                    end $$;
                    create trigger inject_renewal before insert on audit_events
                    for each row execute function injection.fail_renewal()""")
                expect_failure("bee-start", "SOURCE_RENEW_TRANSACTION_FAILED")
                assert sql(source_query) == next_sha and sql("select count(*) from brands") == "1"
                assert sql("select count(*) from idempotency_records") == "0"
                assert sql("select count(*) from audit_events where action='deployment.brand.initialize'") == "0"
                admin_sql("drop trigger inject_renewal on audit_events")
                renew_marker = authorization
            env["OPS_CORE_SIT_SOURCE_RENEW"] = renew_marker
            with ThreadPoolExecutor(2) as pool:
                renewed = list(pool.map(lambda _: serve(), range(2)))
            for proc, _ in renewed:
                proc.terminate()
            receipts = sorted(proc.communicate(timeout=10)[0].decode().strip() for proc, _ in renewed)
            assert receipts == ["SOURCE_ALREADY_RENEWED", "SOURCE_RENEWED"], receipts
            assert sql(source_query) == renew_sha and enrollment_snapshot() == before
            assert sql("select count(*) from audit_events where action='deployment.source.renew'") == "1"
            if args.initialize_brands:
                assert sql("select count(*) from brands where status='ACTIVE' and verification_status='VERIFIED'") == "26"
                assert sql("select id from brands where name='Rituals'") == "fixture_existing"
                assert sql("""select string_agg(name, '|' order by name) from brands
                    where aliases::jsonb ? 'AF&HCO'""") == "Abercrombie & Fitch|Hollister"
                assert sql("select count(*) from idempotency_records") == "1"
                assert sql("""select actor_id || '/' || (details::jsonb->>'approved_by_employee_id') from audit_events
                    where action='deployment.brand.initialize'""") == "bee-sit-release/jm000001"
                for table in ("brand_memberships", "module_memberships", "brand_applications", "grants", "roles"):
                    assert sql(f"select count(*) from {table}") == "0", table

                # A restart with the still-valid marker must honor later edits.
                sql("update brands set status='INACTIVE',revision=revision+1 where id='fixture_existing'")
                proc, branded_ready = serve()
                proc.terminate()
                assert proc.communicate(timeout=10)[0].decode().strip() == "SOURCE_ALREADY_RENEWED"
                assert sql("select status from brands where id='fixture_existing'") == "INACTIVE"
                assert sql("select count(*) from audit_events where action='deployment.brand.initialize'") == "1"
                evidence.update(brands_initialized=26, branded_restart_readiness=branded_ready,
                                existing_brand_id_preserved=True, unauthorized_approver_rejected=True,
                                alias_conflict_rolled_back=True, brand_permissions_preserved=True,
                                later_brand_edit_preserved=True, late_renewal_failure_rolled_back=True)
            env.pop("OPS_CORE_SIT_SOURCE_RENEW")
            updated = sql(snapshot_query)
            _, status = serve()
            assert status == 200 and sql(snapshot_query) == updated
            evidence.update(renew_source=renew_sha, renew_receipts=receipts,
                            previous_source=next_sha, employee_and_schema_rows_preserved=True,
                            wrong_prior_source_rejected=True, renewal_restart_readiness=status)
finally:
    for proc in processes:
        if proc.poll() is None:
            proc.terminate()
            proc.wait(10)
    if started:
        checked([pg / ("pg_ctl.exe" if os.name == "nt" else "pg_ctl"), "-D", cluster, "-w", "-m", "fast", "stop"])
    temp.cleanup()
    evidence["local_processes_stopped"] = True
    args.result.write_text(json.dumps(evidence, indent=2), encoding="utf-8")
print(json.dumps(evidence))
