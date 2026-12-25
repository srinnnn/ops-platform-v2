"""Run from the repository root. Only verify can issue a local candidate receipt."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile


REPOSITORY = "https://github.com/srinnnn/ops-platform-v2.git"
WORKFLOW = ".github/workflows/migration.yml"
MANUAL = "4980ef8207b6250f83f1497c44ce19143f66de68c424d2a3a195baf33362d0c5"
CHECKER = "d5cceae86c474f0345550658fcebf5bdc4872c71d9f73743341671e7fc541e88"
PY = [sys.executable, "-I", "-B", "-X", "utf8"]
SHA = r"[a-f0-9]{40}"
DIGEST = r"[a-f0-9]{64}"
COMPONENTS = ("frontend", "backend", "functions")
# The full base-platform selection previously ran on push to main.
BUILD = ("governance", "history", "source", "boundaries", "scripts", "sdk", "plugin", "archive",
         "selection", "node", "go", "frontend", "backend", "maintenance-go", "maintenance-test",
         "maintenance-vet", "maintenance-build", "maintenance-tool", "maintenance-check", "system")
APPROVAL = ("smoke", "independent-review")
CONTROLS = ("local_acceptance.py", "check_governance.py", "core_governance.py", "governance_receipts.py",
            "public_tree.py", "check_delivery_source.py", "check_boundaries.py", "select_builds.py",
            "ci-target.sh", "ci-security.sh", "base-system.sh")


def require(condition, message):
    if not condition:
        raise ValueError(message)


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def unique(pairs):
    result = {}
    for name, value in pairs:
        require(name not in result, f"重复字段 {name}")
        result[name] = value
    return result


def read(path):
    require(path.is_file() and not path.is_symlink() and path.stat().st_nlink == 1, f"缺少独立文件 {path.name}")
    return json.loads(path.read_text(encoding="utf-8-sig"), object_pairs_hook=unique)


def write(path, data):
    with path.open("x", encoding="utf-8") as file:
        json.dump(data, file, ensure_ascii=False, sort_keys=True, indent=2)
        file.write("\n")


def outside(path):
    value = path.resolve()
    require(not path.is_symlink() and not value.is_relative_to(Path.cwd())
            and not any((p / ".git").exists() for p in (value, *value.parents)), "请使用仓库外的独立目录")
    return value


def git(*args):
    return subprocess.check_output(["git", "--no-replace-objects", *args], encoding="utf-8",
                                   timeout=60, env={**os.environ, "GIT_TERMINAL_PROMPT": "0"}).strip()


def manual_only():
    workflows = [p for p in Path(".github/workflows").iterdir() if p.suffix.lower() in (".yml", ".yaml")]
    require(workflows == [Path(WORKFLOW)] and sha(workflows[0]) == MANUAL, "工作流必须与已核准的手动版本一致")


def check_refs(plan, refs):
    expected = {"refs/heads/main": plan["base"], "refs/heads/" + plan["branch"]: plan["head"],
                f"refs/pull/{plan['pr']}/head": plan["head"]}
    require(all(refs.get(key) == value for key, value in expected.items()), "主线、工作分支或 PR 版本发生变化，须重新验证")


def check_plan(plan):
    require(set(plan) == {"base", "head", "tree", "branch", "pr", "task", "run", "policy"},
            "本轮独立基准字段不全或有多余字段")
    require(all(re.fullmatch(SHA, plan[k]) for k in ("base", "head", "tree"))
            and plan["head"] != plan["base"] and re.fullmatch(DIGEST, plan["policy"]), "基准版本不完整")
    require(type(plan["pr"]) is int and plan["pr"] > 0 and plan["branch"] != "main"
            and re.fullmatch(r"[\w./-]+", plan["branch"]) and not plan["branch"].startswith("-")
            and re.fullmatch(r"[\w-]+", plan["task"]) and re.fullmatch(r"[\w-]+", plan["run"]), "缺少真实分支、PR 或运行编号")
    # The migration PR must also satisfy the public packages and compatibility
    # criteria. The earlier governance-only contract does not cover them.
    if plan["pr"] == 82:
        require(plan["task"] == "local-acceptance" and plan["branch"] == "codex/core-governance"
                and plan["policy"] == "fd9157687642203372cede29b9473d4674e5f98c75d4cc0783a70ac2e217af55",
                "当前 PR 须使用独立固定的本地验收与主线清理条件")


def check_pr(plan, pr):
    require(pr["state"] == "OPEN" and pr["isCrossRepository"] is False
            and pr["baseRefName"] == "main" and pr["headRefName"] == plan["branch"]
            and pr["headRefOid"] == plan["head"] and pr["baseRefOid"] == plan["base"],
            "必须使用相同仓库、分支和主线版本的开放 PR")


def pin(plan):
    check_plan(plan)
    manual_only()
    require(git("rev-parse", "--show-toplevel") and not git("rev-parse", "--show-prefix"), "请从仓库根目录运行")
    require(git("rev-parse", "--is-shallow-repository") == "false", "请先核实完整历史，浅克隆不能放行")
    require(git("rev-parse", "HEAD") == plan["head"] and git("rev-parse", "HEAD^{tree}") == plan["tree"]
            and git("branch", "--show-current") == plan["branch"], "分支、提交或完整文件树不符")
    require(not git("status", "--porcelain", "--untracked-files=all"), "正式验收需要干净的候选目录")
    require(git("merge-base", plan["base"], "HEAD") == plan["base"], "候选没有包含最新主线")
    trusted = outside(Path(__file__)).parent
    for name in CONTROLS:
        source = Path("scripts", name)
        require(source.is_file() and not source.is_symlink() and sha(outside(trusted / name)) == sha(source),
                f"{name} 与独立复审的本机检查程序不同版")
    refs = git("ls-remote", "--refs", REPOSITORY, "refs/heads/main", "refs/heads/" + plan["branch"],
               f"refs/pull/{plan['pr']}/head")
    check_refs(plan, {name: oid for oid, name in (row.split() for row in refs.splitlines())})
    # PR metadata is read-only. No action run or GitHub status is needed.
    metadata = subprocess.check_output(
        ["gh", "pr", "view", str(plan["pr"]), "--repo", "srinnnn/ops-platform-v2", "--json",
         "state,isCrossRepository,baseRefName,baseRefOid,headRefName,headRefOid"],
        encoding="utf-8", timeout=60)
    check_pr(plan, json.loads(metadata, object_pairs_hook=unique))


def check_output(name, text, head):
    text = re.sub(r"\x1b\[[0-9;]*m", "", text)
    if name in ("scripts", "plugin", "frontend", "backend", "maintenance-test"):
        # The company-only profiles are not distributed with this repository.
        for line in text.splitlines():
            if line in ("Company profile tests: NOT_RUN (no controlled profile in this source checkout)",
                        "Company bundled-profile tests: NOT_RUN (company-controlled config is not part of GitHub)"):
                continue
            require(not re.search(r"--- (?:SKIP|FAIL):|^FAIL(?:\s|$)|^FAILED\b|\b[1-9]\d* (?:skipped|failed|todo|pending)\b|"
                                  r"(?:skipped|expected failures|unexpected successes)=[1-9]|\bNOT_RUN\b", line, re.I),
                    f"{name} 含跳过、失败或未执行用例")
    if name in ("scripts", "plugin", "backend"):
        required = 2 if name == "backend" else 1
        require(len(re.findall(r"(?m)^Ran [1-9]\d* tests? in ", text)) >= required
                and not re.search(r"(?m)^Ran 0 tests?", text)
                and len(re.findall(r"(?m)^OK\s*$", text)) >= required,
                f"{name} 缺少 Python 测试结果")
    if name in ("backend", "maintenance-test"):
        require(re.search(r"(?m)^--- PASS: Test\S+", text), f"{name} 缺少 Go 测试结果")
    if name == "frontend":
        counts = re.findall(r"(?m)^[ \t]*Tests\s+([1-9]\d*) passed\s+\((\d+)\)[ \t]*$", text)
        require(len(counts) == 1 and counts[0][0] == counts[0][1], "前端测试未全部执行")
    if name == "sdk":
        counts = {}
        for field in ("tests", "pass", "fail", "cancelled", "skipped", "todo"):
            matches = re.findall(rf"(?m)^# {field} (\d+)\s*$", text)
            require(len(matches) == 1, "SDK 测试未完成")
            counts[field] = int(matches[0])
        require(counts["tests"] == counts["pass"] > 0 and not any(
            counts[k] for k in ("fail", "cancelled", "skipped", "todo")), "SDK 用例缺失、跳过或失败")
    if name == "system":
        marker = f"BASE_SYSTEM_RESULT source={head} status=PASS_SYNTHETIC portal_core=2 functions=0 receipts=true uploads=true company=NOT_RUN"
        require([s for s in text.splitlines() if s.startswith("BASE_SYSTEM_RESULT")] == [marker], "联调结果缺失或错版")
    if name == "selection":
        require(json.loads(text, object_pairs_hook=unique) == {"targets": ["frontend", "backend"]}, "基础构建范围不全")
    if name == "node":
        require(text.strip() == "v24.19.0", "请使用 Node 24.19.0")
    if name in ("go", "maintenance-go"):
        version = "go1.26.2" if name == "go" else "go1.26.12"
        require(text.strip() == version, f"{name} 需要 {version}")


class Run:
    def __init__(self, output, plan):
        self.output = output
        self.plan = plan
        self.steps = {}
        self.env = {k: v for k, v in os.environ.items() if not k.startswith(("GITHUB_", "GIT_"))}
        self.env.update(GIT_NO_REPLACE_OBJECTS="1", GIT_TERMINAL_PROMPT="0",
                        PYTHONDONTWRITEBYTECODE="1", NO_COLOR="1", CI="true",
                        GOTOOLCHAIN="local", GOWORK="off", GOFLAGS="", GOENV="off",
                        PORTAL_CORE_TARGET="http://127.0.0.1:19444", VITE_CORE_OPERATION_RECEIPTS="true",
                        VITE_CORE_OPERATION_RECEIPT_UPLOADS="true", EXPECTED_SOURCE_SHA=plan["head"])

    def execute(self, name, cmd, cwd=".", timeout=1500):
        path = self.output / (name + ".log")
        env = self.env.copy()
        if name in ("governance", "smoke"):
            env.update(GITHUB_BASE_REF="main", GITHUB_HEAD_REF=self.plan["branch"])
        with path.open("xb") as log:
            result = subprocess.run(cmd, env=env, cwd=cwd, timeout=timeout,
                                    stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT)
        self.steps[name] = {"exit": result.returncode, "sha256": sha(path)}
        require(result.returncode == 0, f"{name} 未通过，见 {path.name}")
        check_output(name, path.read_text(encoding="utf-8", errors="replace"), self.plan["head"])
        print(name, "OK", flush=True)

    def basic(self, full):
        tests = []
        for pkg in ("core", "plugin"):
            files = sorted(Path("sdk", pkg, "test").glob("*.test.mjs"))
            require(files, f"{pkg} SDK 测试缺失")
            tests.extend(str(file) for file in files)
        commands = {
            "governance": PY + ["scripts/check_governance.py", "--base", self.plan["base"]],
            "source": PY + ["scripts/check_delivery_source.py", "--candidate"],
            "boundaries": PY + ["scripts/check_boundaries.py"],
            "scripts": PY + ["-m", "unittest", "discover", "-s", "scripts"],
            "sdk": ["node", "--test", "--test-reporter=tap", *tests],
            "plugin": PY + ["frontend/public-extension/test/test_release.py"],
            "archive": PY + ["frontend/tools/package-review-extension.py", "--check"],
            "selection": PY + ["scripts/select_builds.py", "--base-platform", "--all"],
        }
        if full:
            commands["history"] = ["bash", "scripts/ci-security.sh", "--all"]
        failures = []
        for name, cmd in commands.items():
            try:
                self.execute(name, cmd, timeout=600)
            except (OSError, subprocess.SubprocessError, ValueError) as exc:
                if full:
                    raise
                failures.append(str(exc))
        require(not failures, "；".join(failures))

    def build(self):
        require(sys.platform == "linux", "正式构建需要本地 Linux 和同机 Docker")
        with tempfile.TemporaryDirectory(prefix="local-check-") as folder:
            tmp = Path(folder)
            self.env.update(npm_config_prefix=folder, RUNNER_TEMP=folder, GOBIN=folder)
            self.env["PATH"] = str(tmp / "bin") + os.pathsep + self.env["PATH"]
            self.execute("node", ["node", "--version"])
            self.execute("go", ["go", "env", "GOVERSION"])
            self.basic(True)
            self.execute("frontend", ["bash", "scripts/ci-target.sh", "frontend", "--base-platform"])
            # The existing verifier resets GOFLAGS. Only add verbosity to test
            # invocations so skipped tests remain visible even when they exit 0.
            verbose = """go() {
    if [[ "$1" == test ]]; then shift; command go test -v "$@"
    else command go "$@"; fi
}
export -f go
exec bash scripts/ci-target.sh backend --base-platform"""
            self.execute("backend", ["bash", "-ec", verbose])
            self.env["PATH"] = str(Path(os.environ["MAINTENANCE_GOROOT"]).resolve() / "bin") + os.pathsep + self.env["PATH"]
            self.env.pop("GOROOT", None)
            self.execute("maintenance-go", ["go", "env", "GOVERSION"], "backend")
            self.execute("maintenance-test", ["go", "test", "-race", "-v", "-mod=readonly",
                                              "-count=1", "./cmd/maintenance"], "backend")
            self.execute("maintenance-vet", ["go", "vet", "-mod=readonly", "./cmd/maintenance"], "backend")
            self.execute("maintenance-build", PY + ["scripts/verify_maintenance.py"], "backend")
            self.execute("maintenance-tool", ["go", "install", "golang.org/x/vuln/cmd/govulncheck@v1.11.0"], "backend")
            self.execute("maintenance-check", [str(tmp / "govulncheck"), "-mode", "binary",
                                               "dist/maintenance/ops-maintenance"], "backend")
            self.env["PATH"] = os.environ["PATH"]
            self.execute("system", ["bash", "scripts/base-system.sh"])

    def verify(self, material, build, checker):
        plan = self.plan
        manifest = material / "assembly.json"
        context, records = material / "context.json", material / "receipts.json"
        evidence, lock = material / "candidate.json", material / "baseline.lock"
        originals = {"assembly": manifest, "build": build / "build.json", "receipts": records,
                     "context": context, "candidate": evidence, "baseline": lock}
        digests = {name: sha(path) for name, path in originals.items()}
        assembly = read(manifest)
        require(assembly["build_sha256"] == digests["build"], "构建原件与独立装配清单不符")
        validate_build(build, plan)
        bind(plan, read(context), read(evidence), read(lock), digests)
        contract = Path(".srin/tasks") / plan["task"] / "ACCEPTANCE.yaml"
        schema = read(contract)
        require(schema["scope"] == plan["task"] and schema["technical_review"] is True,
                "须按原任务同时完成产品和技术独立复审")
        require(sha(checker) == CHECKER, "请核对仓外受信的验收程序版本")
        self.execute("smoke", PY + ["scripts/check_governance.py", "--base", plan["base"],
                                    "--context", str(context), "--receipts", str(records)])
        self.execute("independent-review", PY + [str(checker), "release", "--contract", str(contract),
                     "--lock", str(lock), "--evidence", str(evidence), "--receipt", str(self.output / "review.json")])
        require(digests == {name: sha(path) for name, path in originals.items()}, "核验期间原件发生变化")
        validate_build(build, plan)
        return {**digests, "review": sha(self.output / "review.json")}


def bind(plan, context, candidate, lock, digests):
    require(context["commit"] == candidate["version"] == plan["head"]
            and context["run"] == candidate["run"] == plan["run"]
            and context["assembly"] == candidate["assembly"] == digests["assembly"]
            and candidate["context_sha256"] == digests["context"]
            and candidate["receipts_sha256"] == digests["receipts"],
            "独立验收、复审与构建的提交、轮次或装配不一致")
    require(lock == {"scope": plan["task"], "policy": plan["policy"]} and candidate["policy"] == plan["policy"],
            "任务或原始基线不一致")
    authors = candidate["author"]
    if isinstance(authors, str):
        authors = [authors]
    require(authors and sorted(authors) == sorted(context["authors"]), "实现者清单不一致")


def trees():
    return {name: git("rev-parse", "HEAD:" + name) for name in COMPONENTS}


def validate_build(build, plan):
    record = read(build / "build.json")
    require(record["plan"] == plan and record["components"] == trees()
            and record["stage"] == "build" and record["result"] == "BUILT"
            and set(record["steps"]) == set(BUILD), "构建版本、组件或步骤不完整")
    for name in BUILD:
        item = record["steps"][name]
        path = build / (name + ".log")
        require(type(item["exit"]) is int and item["exit"] == 0 and path.is_file()
                and not path.is_symlink() and path.stat().st_nlink == 1 and item["sha256"] == sha(path),
                f"{name} 原始日志缺失、改动或运行失败")
        check_output(name, path.read_text(encoding="utf-8", errors="replace"), plan["head"])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="stage", required=True)
    for stage in ("preflight", "build", "verify"):
        sub = modes.add_parser(stage)
        sub.add_argument("--out", type=Path, required=True)
        if stage == "preflight":
            sub.add_argument("--base", required=True)
        else:
            sub.add_argument("--plan", type=Path, required=True)
        if stage == "verify":
            for name in ("material", "build", "checker"):
                sub.add_argument("--" + name, type=Path, required=True)
    args = parser.parse_args()
    out = outside(args.out)
    out.mkdir(mode=0o700, parents=True, exist_ok=False)
    record = {"stage": args.stage, "company": "NOT_RUN", "result": "BLOCKED"}
    try:
        if args.stage == "preflight":
            require(re.fullmatch(SHA, args.base), "请提供完整主线提交")
            plan = {"base": args.base, "head": git("rev-parse", "HEAD"), "branch": git("branch", "--show-current")}
            require(plan["branch"] and git("merge-base", args.base, "HEAD") == args.base, "请核对主线和当前工作分支")
        else:
            plan = read(outside(args.plan))
            pin(plan)
        run = Run(out, plan)
        record.update(plan=plan, steps=run.steps, components=trees())
        if args.stage == "preflight":
            manual_only()
            run.basic(False)
            record["result"] = "PREFLIGHT_ONLY"
        else:
            if args.stage == "build":
                run.build()
                require(set(run.steps) == set(BUILD), "本机构建步骤不完整")
            else:
                record["originals"] = run.verify(outside(args.material), outside(args.build), outside(args.checker))
                require(set(run.steps) == set(APPROVAL), "验收步骤不完整")
            pin(plan)
            require(read(outside(args.plan)) == plan, "独立基准已变化")
            record["result"] = "BUILT" if args.stage == "build" else "LOCAL_CANDIDATE_CHECKED"
    except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError) as exc:
        record["error"] = str(exc)
        write(out / "blocked.json", record)
        print("BLOCKED", exc, file=sys.stderr)
        return 1
    write(out / (args.stage + ".json"), record)
    print(record["result"], out)
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (OSError, ValueError) as exc:
        print("BLOCKED", exc, file=sys.stderr)
        raise SystemExit(1)
