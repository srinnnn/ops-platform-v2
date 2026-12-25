"""Cross-check independent smoke records. This does not issue a release verdict.

The caller owns the trusted run, assembly, scope/case plan and read-only evidence directory.
Never infer these from a candidate's receipt index.
"""
import hashlib
import json
from pathlib import Path
import re


ROOT = Path(__file__).resolve().parents[1]


def _fields(obj, fields, label):
    if not isinstance(obj, dict) or set(obj) != set(fields.split()):
        raise ValueError(f"{label} 需要且仅允许以下字段：{fields}")


def _unique(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("原件含重复 JSON 字段")
    return result


def _identity(value):
    if not isinstance(value, str) or not re.fullmatch(r"[\w.@/-]+", value):
        raise ValueError("需要独立执行者和实现者的单一身份标识")
    return value.casefold()


def _text(value):
    return isinstance(value, str) and bool(value.strip()) and value == value.strip()


def _read_record(directory, ref):
    name = ref["path"]
    if not isinstance(name, str) or not re.fullmatch(r"[\w-][\w.-]*\.json", name):
        raise ValueError("原件须为证据目录下的 JSON 文件名")
    path = directory / name
    if path.is_symlink() or not path.is_file() or path.resolve().parent != directory:
        raise ValueError("原件缺失或路径越界")
    info = path.stat()
    if info.st_nlink != 1:
        raise ValueError("原件必须独立存放，不能与其他路径共用文件")
    if info.st_size > 2_000_000:
        raise ValueError("原件超过 2 MB")
    raw = path.read_bytes()
    if hashlib.sha256(raw).hexdigest() != ref["sha256"]:
        raise ValueError("原件 SHA256 摘要不符")
    return json.loads(raw.decode("utf-8-sig"), object_pairs_hook=_unique)


def _execution(record, commit, assembly, run, scope, plan):
    _fields(record, "commit assembly run scope authors executor execution_id command exit_code cases", "执行原件")
    if record["commit"] != commit or record["assembly"] != assembly:
        raise ValueError("原件与指定的提交或装配清单摘要不符")
    if record["run"] != run or record["scope"] != scope:
        raise ValueError("原件与指定的运行编号或范围不符")
    if not _text(record["command"]) or not _text(record["execution_id"]):
        raise ValueError("缺少执行入口或执行编号")
    if type(record["exit_code"]) is not int or record["exit_code"] != 0:
        raise ValueError("执行未正常结束")
    if not isinstance(record["authors"], list) or not record["authors"]:
        raise ValueError("缺少实现者清单")
    if not isinstance(record["cases"], list) or not record["cases"]:
        raise ValueError("缺少实测用例")
    remaining = set(plan)
    for case in record["cases"]:
        _fields(case, "case status expected actual", "用例")
        name = case["case"]
        if not _text(name) or name not in remaining:
            raise ValueError("用例编号重复或未登记")
        remaining.remove(name)
        if case["expected"] != plan[name]:
            raise ValueError(f"{name} 的预期值与验收基线不符")
        actual = case["actual"]
        if case["status"] != "PASS" or actual != plan[name]:
            raise ValueError(f"{name} 未执行、未通过或实测结果与预期不符")
        if re.fullmatch(r"pass(?:ed)?|ok|success|通过|成功|n/?a|(?:skip(?:ped)?|not run|未执行|跳过)(?:[:： ].*)?",
                        actual, re.IGNORECASE):
            raise ValueError(f"{name} 缺少实际观测值，不能仅填写状态")
    if remaining:
        raise ValueError("缺少必验用例：" + ", ".join(sorted(remaining)))
    return {_identity(v) for v in record["authors"]}, _identity(record["executor"])


def validate_receipts(bundle: dict, *, commit: str, assembly: str, run: str, authors: list[str],
                      expected: dict[str, dict[str, str]], evidence_dir: Path) -> None:
    """Validate one independently collected JSON record per expected scope."""
    if not isinstance(commit, str) or not re.fullmatch("[0-9a-f]{40}", commit) or not _text(run):
        raise ValueError("需指定完整提交和本轮运行编号")
    if not isinstance(assembly, str) or not re.fullmatch("[0-9a-f]{64}", assembly):
        raise ValueError("需独立指定完整的装配清单摘要")
    if not isinstance(expected, dict) or not expected:
        raise ValueError("需独立指定完整的待验范围")
    for scope, plan in expected.items():
        if not _text(scope) or not isinstance(plan, dict) or not plan:
            raise ValueError("每个范围必须登记必验用例")
        if not all(_text(name) and _text(value) for name, value in plan.items()):
            raise ValueError(f"{scope} 用例编号或预期值缺失")
    _fields(bundle, "receipts", "回执索引")
    if not isinstance(bundle["receipts"], list):
        raise ValueError("回执索引必须是列表")
    try:
        directory = evidence_dir.resolve(strict=True)
        if (not directory.is_dir() or directory.is_relative_to(ROOT)
                or any((p / ".git").exists() for p in (directory, *directory.parents))):
            raise ValueError("原件须保存在仓库外的独立证据目录")
    except (OSError, RuntimeError, AttributeError) as error:
        raise ValueError("无法定位独立证据目录") from error

    if not isinstance(authors, list) or not authors:
        raise ValueError("独立基准缺少实现者清单")
    contributors = {_identity(value) for value in authors}
    pending = set(expected)
    digests, executions = set(), set()
    for ref in bundle["receipts"]:
        _fields(ref, "scope path sha256", "原件引用")
        scope = ref["scope"]
        if not _text(scope) or scope not in pending:
            raise ValueError(f"回执范围重复或未登记：{scope}")
        pending.remove(scope)
        try:
            record = _read_record(directory, ref)
            developers, executor = _execution(record, commit, assembly, run, scope, expected[scope])
        except (ValueError, OSError, RuntimeError) as error:
            raise ValueError(f"{scope} 证据无效：{error}") from error
        execution = record["execution_id"].casefold()
        if ref["sha256"] in digests or execution in executions:
            raise ValueError(f"{scope} 复用了其他范围的原件或执行编号")
        digests.add(ref["sha256"])
        executions.add(execution)
        if contributors != developers or executor in contributors:
            raise ValueError("实现者必须与独立基准一致，执行者须独立于全部实现者")
    if pending:
        raise ValueError("缺少本轮回执：" + ", ".join(sorted(pending)))
