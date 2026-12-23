"""Compare historical AF/HCO receipts on demand, outside the default pipeline."""
from __future__ import annotations

import difflib
import re
import subprocess
import sys
import tempfile
from pathlib import Path


PRODUCTS = ("frontend", "backend", "functions")
CHECKER = "scripts/check_acceptance.py"
CONTRACT_DIR = "governance/afhco-acceptance"
CONTRACT = CONTRACT_DIR + "/ACCEPTANCE.yaml"
EVIDENCE_DIR = "acceptance/afhco"
EVIDENCE = EVIDENCE_DIR + "/ci.json"
POLICY = {
    CHECKER, "scripts/acceptance_ci.py", ".github/workflows/migration.yml",
    "scripts/local_acceptance.py", "scripts/test_local_acceptance.py",
    "UI.md", "docs/design/approved-workspace-admin.html",
}
# Select the P4 workflow, including its regression tests. Brand icons, daily
# reporting and P1-P3 applications are independent of the task/extension flow.
DEDICATED = re.compile(
    r"frontend/(?:anf-extension/|frontend/public/assets/anf-review/|deploy/af-hco-proxy\.|"
    r"tools/(?:package-anf-extension|test[-_]af[-_]hco|workstation-anf-|workstation-preview/anf)|"
    r"frontend/src/(?:(?:workspace|api)/(?:[Aa]nf|[^/]+\.anf\.)|test/fixtures/af_hco_))"
    r"|backend/(?:cmd/af-stop-witness/|internal/core/(?:af_review_|anf_|browser_review[._]|"
    r"sit_(?:anf_|hco_)|testdata/af_hco_))"
    r"|functions/p4/(?:tools/anf/|(?:tests/(?:fixtures/|test_)?)?(?:anf_|af_hco_|browser_review[._]))"
)
SHARED = re.compile(
    r"frontend/(?:deploy/|frontend/src/(?:App\.|downloads/EmployeeClientDownload|workspace/(?:PlatformDispatches|EmployeeWorkspace|TaskLaunch|TaskNotificationFields|"
    r"EmployeeTaskDetail|EmployeeReviewProgress|OriginalWorkspacePage|[Ww]orkflowTemplate|ReviewRecovery)"
    r"|api/(?:review|workflowTemplate)))"
    r"|backend/(?:internal/core|cmd/(?:core|openapi))/(?:.*review|.*task|.*workflow|sit_|automation\.|app\.|core\.)"
    r"|functions/p4/(?:tests/)?[^/]+$"
)
BRAND = re.compile(
    rb"(?<![a-zA-Z0-9])(?:anf|af|hco)(?![a-z])|(?:Anf|ANF|Hco|HCO)(?![a-z])"
    rb"|(?<![a-zA-Z0-9])AF(?![a-z])|(?i:abercrombie|hollister)"
    rb"|e4df136a99874a164cf5910e8f8921c9|ac21743329a6a4f80f7be4438c19c5ef"
)
LAUNCH = re.compile(rb"notification\s*:\s*undefined|quick\s*:\s*true|" + "上传原表用插件复查|不发提醒".encode())


def git(*args: str) -> bytes:
    return subprocess.check_output(["git", "--no-replace-objects", "--literal-pathspecs", *args])


def scope_lines(rev, name):
    # P1 and P4 share these files. Remove only the P1-specific functions before comparing.
    if not git("ls-tree", rev, "--", name):
        return []
    lines = git("cat-file", "blob", f"{rev}:{name}").splitlines()
    excluded = False
    result = []
    for line in lines:
        if line.startswith(b"func "):
            excluded = (line.startswith(b"func TestAnfHcoDaily") or
                        line.startswith(b"func (s TaskWorkspaceScope) validP1Workspace("))
        if not excluded or b"p4-anf-hco-review" in line:
            result.append(line)
        if line == b"}":
            excluded = False
    return result


def affects_brand(base: str, paths: list[str]) -> bool:
    product = [name for name in paths if not name.endswith(".md") and "daily" not in name.lower()]
    if any(DEDICATED.match(name) for name in product):
        return True
    # Shared launch, review and API files also serve other applications. Only examine
    # added/deleted lines, without surrounding context or external diff drivers.
    for name in product:
        if not SHARED.match(name):
            continue
        launch = name.startswith("frontend/frontend/src/workspace/TaskLaunch.")
        if name in ("backend/internal/core/task_workspace_scope.go",
                    "backend/internal/core/task_workspace_scope_test.go"):
            patch = b"\n".join(difflib.diff_bytes(difflib.unified_diff, scope_lines(base, name),
                                                 scope_lines("HEAD", name), n=0, lineterm=b""))
        else:
            patch = git("diff", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color",
                        "--text", "-U0", base, "HEAD", "--", name)
        if any((BRAND.search(line[1:]) and not re.search(rb"(?i:p1-anf-hco-daily|anfHcoDaily|anf_daily)", line))
               or (launch and LAUNCH.search(line[1:])) for line in patch.split(b"\n")
               if line.startswith((b"+", b"-")) and not line.startswith((b"+++ ", b"--- "))):
            return True
    return False


def check(base: str) -> int:
    if not re.fullmatch("[a-f0-9]{40}", base) or git("cat-file", "-t", base).strip() != b"commit":
        raise ValueError("Supply the full, available base commit for AF/HCO verification.")
    names = git("diff", "--no-renames", "--name-only", "-z", base, "HEAD", "--")
    paths = [name.decode("utf-8") for name in names.split(b"\0") if name]
    evidence_changed = any(name == EVIDENCE_DIR or name.startswith(EVIDENCE_DIR + "/") for name in paths)
    if not evidence_changed and not affects_brand(base, paths):
        print("AF/HCO acceptance not applicable: no matching product or evidence changes.")
        return 0
    if any(name in POLICY or name.startswith(CONTRACT_DIR + "/") or name == CONTRACT_DIR for name in paths):
        raise ValueError("Submit AF/HCO product or evidence changes separately from the checker, workflow and standards.")
    files = git("ls-tree", "-r", "-z", "HEAD", "--", EVIDENCE_DIR).split(b"\0")
    if len(files) != 2 or not re.fullmatch(rb"100644 blob [a-f0-9]{40}\tacceptance/afhco/ci\.json", files[0]):
        raise ValueError("Commit only acceptance/afhco/ci.json. Keep screenshots and raw evidence outside Git.")
    git("diff", "--exit-code", "--quiet", "HEAD", "--", *PRODUCTS, CONTRACT_DIR, EVIDENCE_DIR)
    with tempfile.TemporaryDirectory() as folder:
        checker = Path(folder) / "check_acceptance.py"
        checker.write_bytes(git("cat-file", "blob", f"{base}:{CHECKER}"))
        return subprocess.run([sys.executable, "-I", str(checker), "ci", "--root", ".",
                               "--contract", CONTRACT, "--evidence", EVIDENCE]).returncode


if __name__ == "__main__":
    try:
        if len(sys.argv) != 2:
            raise ValueError("Usage: acceptance_ci.py BASE_COMMIT")
        sys.exit(check(sys.argv[1]))
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        sys.exit(f"AF/HCO verification failed: {error}")
