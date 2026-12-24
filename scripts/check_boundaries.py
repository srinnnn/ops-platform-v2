"""Check build contexts and direct imports across Functions domains."""
from __future__ import annotations

import ast
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]
CONTEXTS = {
    "frontend": ("Dockerfile", "frontend/package.json"),
    "backend": ("Dockerfile", "go.mod"),
    "functions": ("Dockerfile", "p4/pyproject.toml"),
}
DOMAIN_ROOTS = {
    "p1": ("p1_platform",),
    "p2": ("p2-image/backend/dam_control_center", "p2-image/backend/image_naming_ui"),
    "p3": ("p3",),
    "p4": ("p4",),
}
OWNERS = {
    "ops_p1_data": "p1",
    "p1_platform": "p1",
    "dam_control_center": "p2",
    "image_naming_ui": "p2",
    "p3": "p3",
    "p4": "p4",
}
# Removed report applications must not reappear as implicit P1 dependencies.
DAILY_PACKAGE = re.compile(r"(?:p1_\w+_daily|\w+_daily_report)", re.IGNORECASE)
DAILY_ROOT = re.compile(r".+-daily-report(?:前端|后端)", re.IGNORECASE)
CONTEXT_ESCAPE = re.compile(r'(^|[\s"\[])(?:\.\./)+')
BUSINESS_REPOS = {"ops-p1-data", "ops-p2-image", "ops-p3-config", "ops-p4-review", "ops-portal"}


def check_core() -> None:
    # Match literal Go imports and module requirements, not application IDs
    # embedded in authorization contracts or fixtures.
    module = ROOT / "backend" / "go.mod"
    owned_repos = "|".join(sorted(BUSINESS_REPOS))
    business_module = rf'github\.com/srinnnn/(?:{owned_repos})(?:/|[\s"])'
    if re.search(business_module, module.read_text(encoding="utf-8")):
        raise ValueError("Core depends on a business application module")
    path_pattern = re.compile(rf'^\s*(?:import\s+)?(?:[.\w]+\s+)?"(?:{business_module}|github\.com/srinnnn/ops-platform-v2/(?:frontend|functions)/)', re.M)
    for path in module.parent.rglob("*.go"):
        if path_pattern.search(path.read_text(encoding="utf-8")):
            raise ValueError(f"{path.relative_to(ROOT)} imports a business implementation")


def check_contexts() -> None:
    for name, required in CONTEXTS.items():
        scope = ROOT / name
        for path in required:
            if not (scope / path).is_file():
                raise ValueError(f"{name}: missing build input {path}")
        for dockerfile in scope.glob("Dockerfile*"):
            if dockerfile.name.endswith(".dockerignore"):
                continue
            if dockerfile.is_file():
                instructions = dockerfile.read_text(encoding="utf-8").replace("\\\n", " ")
                for line_no, line in enumerate(instructions.splitlines(), 1):
                    if re.match(r"\s*(ADD|COPY)\s", line, re.I) and CONTEXT_ESCAPE.search(line):
                        raise ValueError(f"{dockerfile}:{line_no}: path leaves the build context")


def imports_in(tree: ast.AST):
    for statement in ast.walk(tree):
        if isinstance(statement, ast.Import):
            yield from (name.name for name in statement.names)
        elif isinstance(statement, ast.ImportFrom) and statement.level == 0 and statement.module:
            yield statement.module


def check_domain_imports() -> int:
    functions = ROOT / "functions"
    count = 0
    violations = []
    for entry in functions.iterdir():
        if DAILY_ROOT.fullmatch(entry.name) or DAILY_PACKAGE.fullmatch(entry.stem):
            violations.append(f"{entry.relative_to(ROOT)} belongs in an application checkout")
    for domain, roots in DOMAIN_ROOTS.items():
        for root in (functions / path for path in roots):
            if not root.is_dir():
                raise ValueError(f"{domain}: missing implementation root {root.relative_to(ROOT)}")
            for file in sorted(root.rglob("*.py")):
                parts = file.relative_to(root).parts
                if "test" in parts or "tests" in parts or file.name.startswith("test_"):
                    continue
                count += 1
                tree = ast.parse(file.read_bytes(), filename=str(file))
                for name in imports_in(tree):
                    owner = OWNERS.get(name.partition(".")[0])
                    if DAILY_PACKAGE.fullmatch(name.partition(".")[0]):
                        violations.append(f"{file.relative_to(ROOT)} imports removed application {name}")
                    elif owner and owner != domain:
                        violations.append(f"{file.relative_to(ROOT)} imports {name} ({owner})")
    if violations:
        raise ValueError("Direct cross-domain imports:\n" + "\n".join(violations))
    return count


if __name__ == "__main__":
    check_contexts()
    check_core()
    checked = check_domain_imports()
    print(f"PASS: three build contexts, Core application dependencies, and {checked} Functions modules")
