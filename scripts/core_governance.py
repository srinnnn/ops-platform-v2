"""Project-local checks for the controlled review path, never a release authority."""
from __future__ import annotations

import json
import os
from pathlib import Path, PurePosixPath
import re
import subprocess

from governance_receipts import validate_receipts


CATALOG = "governance/core-catalog.json"
# The repository's known minimum, not a claim about the running environment.
BRANDS = {
    "afhco": {"anf", "hco"}, "aape": {"aape"}, "bape": {"bape"},
    "biore": {"biore"}, "columbia": {"columbia"}, "nespresso": {"nespresso"},
    "rapido": {"rapido"}, "rituals": {"rituals"},
}
EXT = "frontend/anf-extension/"
BRAND_TESTS = {
    "anf": "activity-scope", "hco": "activity-scope", "bape": "test/bape-task",
    "rapido": "test/rapido-promotion", "columbia": "test/columbia-list",
    "nespresso": "test/nespresso-page",
    **dict.fromkeys(("aape", "rituals", "biore"), "test/merchant-context"),
}
SHARED = {
    "core": "backend/internal/core/grant_validity_test.go",
    "plugin": EXT + "test/connection.test.mjs",
    "project": "scripts/test_core_governance.py",
}
CAPABILITIES = {
    "identity": "uac_domain_account", "access": "management", "brands": "management_read",
    "tasks": "task_workspace", "files": "files", "audit": "audit_query",
    "notifications": "task_notifications",
}
CONSUMERS = {
    "portal": "frontend/frontend/src/api/core.ts", "p1": "functions/p1_platform/boundary.py",
    "p2": "functions/p2-image/backend/brand_registry.py", "p3": "functions/p3/api.py",
    "p4": "functions/p4/pilot.py", "plugin": EXT + "extension/manifest.json",
}
PROJECT_FILES = {
    "AGENTS.md", "README.md", "RULES-INDEX.md", ".srin/MEMORY.md", CATALOG,
    "docs/CHANGELOG.md", "docs/PLATFORM.md", "docs/SDK-INVENTORY.md",
    "docs/SDK-GOVERNANCE-PLAN.md", "docs/CORE-GOVERNANCE.md",
    "scripts/check_governance.py", "scripts/core_governance.py",
    "scripts/governance_receipts.py", "scripts/test_core_governance.py",
    "scripts/test_governance_receipts.py",
    "scripts/public_tree.py", "scripts/test_public_tree.py",
    "scripts/local_acceptance.py", "scripts/test_local_acceptance.py",
    "scripts/acceptance_ci.py", "scripts/test_acceptance_ci.py",
    ".github/workflows/migration.yml", "docs/DEVELOPMENT.md",
    ".srin/tasks/local-acceptance/REQUIREMENTS.md",
    ".srin/tasks/local-acceptance/ACCEPTANCE.yaml",
}
SDK = re.compile(r"(?:^|[/._-]|core|business|brand|plugin)sdk(?:v?\d+)?(?:[/._-]|$)", re.I)
# Flag new brand literals, comparisons and compiled-in mappings in Core.
# Existing lines in the trusted base are grandfathered, not copied into a whitelist.
BRAND_NAMES = {**{key: key for key in BRANDS}, **dict.fromkeys(("af", "anf", "hco"), "afhco")}
BRAND_WORD = "|".join(sorted(BRAND_NAMES, key=len, reverse=True))
BRAND_COMPARE = re.compile(
    rf"""(?ix)
    \b\w*(?:brand|shop)(?:id|code)?\b\s*(?:==|!=|:)\s*(?:["\x60][^"\x60]+["\x60]|[1-9])
    | ["\x60][^"\x60]+["\x60]\s*(?:==|!=)\s*(?:\w+\.)*\w*(?:brand|shop)(?:id|code)?\b
    | \b(?:{BRAND_WORD})\w*(?:brand|shop|toolkit|application|app)\w*\b
    | ["\x60](?:{BRAND_WORD}|anf0s01|hco0s01|sit-(?:{BRAND_WORD})-review)["\x60]
    | \b(?:case|if|switch)\s+[^\n]*\b(?:{BRAND_WORD})\b
    """)
# Legacy source uses both chrome_bape.go and AnfJobHistory.tsx.
PRODUCT = ("frontend/frontend/src/", EXT, "backend/internal/core/", "functions/")
IMPORT = re.compile(rf"""(?i)(?:^|\s)(?:from|import|require)\b.*?(?:tools|brands)[./]({BRAND_WORD})\b""")
CORE_PREFIX = "backend/internal/core/"


def _unique(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("治理清单或证据含重复字段")
    return obj


def _read(path):
    if path.stat().st_size > 2_000_000:
        raise ValueError(f"清单文件过大：{path.name}")
    data = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=_unique)
    if not isinstance(data, dict):
        raise ValueError(f"需要 JSON 对象：{path.name}")
    return data


def _keys(data, expected, label):
    if not isinstance(data, dict) or set(data) != expected:
        raise ValueError(f"{label} 范围不符，请核对登记项：{', '.join(sorted(expected))}")


def validate_catalog(root):
    data = _read(root / CATALOG)
    _keys(data, {"version", "project", "maintenance", "reference", "agent", "memory",
                 "catalog", "capabilities", "consumers", "smoke", "brands"}, "中台目录")
    if (data["version"], data["project"], data["maintenance"], data["agent"],
            data["memory"], data["catalog"]) != (
            1, "core", "main", "AGENTS.md", ".srin/MEMORY.md", "docs/SDK-INVENTORY.md"):
        raise ValueError("中台 Agent、记忆、维护分支或能力目录错误")
    if data["reference"] != "7306631645d973796cc2326f08043a47438cc8da":
        raise ValueError("请核实本批登记的来源版本")
    _keys(data["capabilities"], set(CAPABILITIES), "中台职责")
    if data["consumers"] != CONSUMERS:
        raise ValueError("调用方入口与本批基准不符")
    if data["smoke"] != SHARED:
        raise ValueError("中台、项目或插件冒烟入口与本批基准不符")
    _keys(data["brands"], set(BRANDS), "已知品牌")
    paths = [data["agent"], data["memory"], data["catalog"], *data["consumers"].values(),
             *data["smoke"].values()]
    for name, pair in data["capabilities"].items():
        prefix = CORE_PREFIX + CAPABILITIES[name]
        if pair != [prefix + ".go", prefix + "_test.go"]:
            raise ValueError(f"{name} 需登记本职责的中台实现和测试")
        paths.extend(pair)
    for name, scopes in BRANDS.items():
        _keys(data["brands"][name], scopes, name)
        for scope in scopes:
            if data["brands"][name][scope] != EXT + BRAND_TESTS[scope] + ".test.mjs":
                raise ValueError(f"{scope} 需要本范围已核实的测试入口")
        paths.extend(data["brands"][name].values())
    for item in paths:
        if (not isinstance(item, str) or "\\" in item or ":" in item
                or ".." in PurePosixPath(item).parts or PurePosixPath(item).is_absolute()):
            raise ValueError(f"登记路径无效：{item}")
        path = root / item
        if not path.is_file() or path.resolve() != path or not path.stat().st_size:
            raise ValueError(f"治理入口缺失或不属于本工作树：{item}")
    return set(SHARED).union(*BRANDS.values())


def _owners(path):
    # A P4 tool's entire subtree belongs to that tool, including generic file names.
    for prefix in ("functions/p4/tools/", "brands/", "frontend/brands/"):
        if path.startswith(prefix):
            key = path[len(prefix):].split("/")[0].lower()
            return {BRAND_NAMES.get(key, key)}
    if not path.startswith(PRODUCT):
        return set()
    # The historic extension directory is shared, not owned by AF.
    name = path.removeprefix(EXT)
    name = re.sub(r"(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])", "_", name)
    return {BRAND_NAMES[word] for word in re.split("[^a-z0-9]+", name.lower()) if word in BRAND_NAMES}


def check_scope(branch, paths):
    owners = set().union(*(_owners(p) for p in paths))
    if len(owners) > 1:
        raise ValueError(f"同一变更涉及多个品牌 {sorted(owners)}，请拆回各自项目")
    for path in sorted(paths):
        if ((SDK.search(path) and (not path.endswith(".md") or path.lower().startswith("sdk/")))
                or path.startswith("backend/cmd/openapi/") or path == "backend/docs/openapi.json"):
            raise ValueError(f"{path} 涉及公共 SDK，请先说明现有接口缺口并提交负责人逐项审批，普通检查不签发批准")
        if branch == "codex/core-governance" and path not in PROJECT_FILES and not path.startswith(
                ".srin/tasks/core-governance/"):
            raise ValueError(f"{path} 超出本次中台治理范围，请退回对应项目")
        if branch.startswith("brand/"):
            brand = branch.split("/", 1)[1]
            if brand not in BRANDS or _owners(path) != {brand} or path.startswith(CORE_PREFIX):
                raise ValueError(f"{path} 不属于品牌分支 {branch} 的可写范围，请核实归属")


def _git(root, *args):
    return subprocess.check_output(["git", "-C", str(root), *args], env=os.environ).decode("utf-8")


def _names(root, *args):
    return set(filter(None, _git(root, *args, "-z").split("\0")))


def check_delta(root, base):
    """Include both paths of renames, staged content and local/untracked edits."""
    if base is not None:
        if not re.fullmatch("[a-f0-9]{40}", base):
            raise ValueError("范围检查需要可信的完整基准提交")
        base = _git(root, "merge-base", base, "HEAD").strip()
    else:
        base = "HEAD"
    branch = os.environ.get("GITHUB_HEAD_REF") or _git(root, "branch", "--show-current").strip()
    new = _names(root, "ls-files", "--others", "--exclude-standard")
    diff = ("diff", "--no-renames", "--no-ext-diff", "--no-textconv")
    # Also examine the index: an unstaged reversal must not hide a staged violation.
    for staged in [(), ("--cached",)]:
        names = _names(root, *diff, *staged, base, "--name-only")
        if not staged:
            names |= new
        check_scope(branch, names)
        for name in sorted(names):
            core = name.startswith(CORE_PREFIX) and name.endswith(".go") and not name.endswith("_test.go")
            owners = _owners(name)
            if not core and not (owners and name.endswith((".py", ".js", ".mjs", ".ts", ".tsx"))):
                continue
            if name in new and not staged:
                path = root / name
                if path.is_symlink() or path.resolve() != path:
                    raise ValueError(f"需核实新增文件 {name}")
                lines = path.read_text("utf-8").splitlines()
            else:
                patch = _git(root, *diff, *staged, "--unified=0", base, "--", name)
                lines = [line[1:] for line in patch.splitlines() if line.startswith("+")]
            for line in lines:
                if line.lstrip().startswith(("//", "#")):
                    continue
                if any(BRAND_NAMES[match.lower()] not in owners for match in IMPORT.findall(line)):
                    raise ValueError(f"{name} 直接引用其他品牌内部代码，请改用已发布接口")
                if core and BRAND_COMPARE.search(line):
                    raise ValueError(f"{name} 新增品牌或店铺特判，请移到品牌适配或使用已授权登记")
    return branch


def check_records(root, context, index, scopes):
    """An independent operator supplies the external run manifest and original records."""
    if _git(root, "status", "--porcelain", "--untracked-files=normal").strip():
        raise ValueError("请先固定干净候选提交，再核实本轮证据")
    for path in (context, index):
        if (path.resolve().is_relative_to(root) or path.is_symlink() or not path.is_file()
                or path.stat().st_nlink != 1 or any((p / ".git").exists() for p in path.resolve().parents)):
            raise ValueError("验收基准和原件索引须从受控的仓外位置读取")
    expected = _read(context)
    _keys(expected, {"commit", "run", "assembly", "authors", "expected"}, "本轮验收基准")
    head = _git(root, "rev-parse", "HEAD").strip()
    if (expected["commit"] != head or not isinstance(expected["expected"], dict)
            or not scopes.issubset(expected["expected"])):
        raise ValueError("本轮提交或应验范围不符，不能删减中台、插件或品牌")
    validate_receipts(_read(index), commit=head, run=expected["run"], assembly=expected["assembly"],
                      authors=expected["authors"], expected=expected["expected"],
                      evidence_dir=index.resolve().parent)
