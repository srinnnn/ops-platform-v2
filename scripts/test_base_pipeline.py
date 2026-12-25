"""Guard the base CI entrypoint and preserve historical checks explicitly."""
from pathlib import Path
import subprocess
import unittest

ROOT = Path(__file__).resolve().parents[1]

class BasePipelineContractTests(unittest.TestCase):
    def test_default_pipeline_keeps_security_and_governance(self):
        workflow=(ROOT/'.github/workflows/migration.yml').read_text(encoding='utf-8')
        for command in ('scripts/check_governance.py', 'scripts/ci-security.sh', 'scripts/check_boundaries.py',
                        'scripts/check_delivery_source.py', 'python3 -m unittest discover -s scripts'):
            self.assertIn(command,workflow)
        self.assertIn('select_builds.py --base-platform --all',workflow)
        self.assertIn('select_builds.py --base-platform --base',workflow)
        self.assertIn("VITE_CORE_OPERATION_RECEIPTS: 'true'",workflow)
        self.assertIn("VITE_CORE_OPERATION_RECEIPT_UPLOADS: 'true'",workflow)
        self.assertNotIn('profile=backend/config/bee-sit.json',workflow)
        self.assertIn('run: bash scripts/base-system.sh',workflow)
        self.assertIn("if: github.event_name == 'workflow_dispatch' && inputs.legacy_functions",workflow)
        self.assertIn('run: bash tests/system/run-linux.sh',workflow)

    def test_default_pipeline_does_not_require_project_receipts(self):
        source = (ROOT / ".github/workflows/migration.yml").read_text(encoding="utf-8")
        self.assertNotRegex(source, r"governance/[^/\s]+-acceptance(?:/|\b)")
        for marker in ("acceptance_ci.py", "acceptance/"):
            self.assertNotIn(marker, source)

    def test_retired_evidence_directory_stays_out_of_git(self):
        tracked = subprocess.check_output(["git", "ls-files", "-z", "--", "acceptance"], cwd=ROOT)
        self.assertFalse(tracked, "Keep project evidence outside Git.")

    def test_core_base_checks_are_not_empty_or_packaging_substitutes(self):
        script=(ROOT/'scripts/ci-target.sh').read_text(encoding='utf-8')
        self.assertIn('bash backend/scripts/verify-company-base.sh',script)
        for prefix in ('TestTaskNotifications','TestExecutionDisplay','TestBEETaskNotification','TestBEESecretProvider'):
            self.assertIn(prefix,script)
        self.assertIn('CORE_BASE_REQUIRED_TEST_MISSING',script)
        self.assertIn('build_tags=timetzdata,baseplatform',script)
        self.assertIn('go run -mod=readonly ./cmd/openapi',script)
        self.assertIn('if [[ "$scope" == --legacy ]]; then',script)
        self.assertIn('node --test frontend/modules/p2-image/tests/test_core_csrf.cjs',script)

    def test_portal_build_includes_public_assets_in_both_local_contexts(self):
        staging = (ROOT / 'scripts/base-system.sh').read_text(encoding='utf-8')
        dockerfile = (ROOT / 'frontend/Dockerfile.local').read_text(encoding='utf-8')
        allowed = (ROOT / 'frontend/Dockerfile.local.dockerignore').read_text(encoding='utf-8').splitlines()
        self.assertIn('git archive HEAD:frontend/frontend public | tar -x -C "$run/portal/frontend"', staging)
        self.assertIn('!frontend/public/', allowed)
        self.assertIn('!frontend/public/**', allowed)
        self.assertLess(dockerfile.index('COPY frontend/public ./public'), dockerfile.index('pnpm build'))

    def test_independent_system_smoke_stays_isolated(self):
        script=(ROOT/'scripts/base-system.sh').read_text(encoding='utf-8')
        for fragment in ('--network none', '--network "container:$core"', 'ops.base.run=$id',
                         'org.opencontainers.image.revision=$sha', 'operation_receipts', 'operation_receipt_uploads',
                         '/api/p1/health','/api/p2/health','/api/p3/v1/health','/api/p4/health',
                         '"$code" == 401', 'functions=0', 'status=PASS_SYNTHETIC'):
            self.assertIn(fragment,script)
        self.assertNotIn('functions/Dockerfile',script)
        self.assertNotIn('config/bee-sit.json',script)
        self.assertLess(script.index(': > "$run/api.json"'), script.index('-o "$run/api.json"'))
        dockerfile=(ROOT/'frontend/Dockerfile.local').read_text(encoding='utf-8')
        self.assertIn('ARG VITE_CORE_OPERATION_RECEIPTS=true',dockerfile)
        self.assertIn('ARG VITE_CORE_OPERATION_RECEIPT_UPLOADS=true',dockerfile)
        self.assertIn('COPY --chmod=0444 deploy/nginx.conf /etc/nginx/nginx.conf',dockerfile)
        legacy=(ROOT/'tests/system/run-linux.sh').read_text(encoding='utf-8')
        self.assertIn('--build-arg VITE_CORE_OPERATION_RECEIPTS=false --build-arg VITE_CORE_OPERATION_RECEIPT_UPLOADS=false',legacy)

if __name__ == '__main__':
    unittest.main()
