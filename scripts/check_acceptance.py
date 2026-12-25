#!/usr/bin/env python3
"""Check a versioned acceptance plan and its evidence. Python 3.10+, no network."""
import argparse
import hashlib
import json
import re
import subprocess
import sys
from pathlib import Path


def require(condition, message):
    if not condition:
        raise ValueError(message)


def unique(items):
    result = {}
    for key, val in items:
        require(key not in result, f"重复字段 {key}")
        result[key] = val
    return result


def read(path):
    require(path.stat().st_size < 2_000_000, f"{path.name} 超过 2MB")
    data = json.loads(path.read_text(encoding="utf-8-sig"), object_pairs_hook=unique)
    require(type(data) is dict, f"{path.name} 应为对象")
    return data


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def is_sha(value):
    return isinstance(value, str) and re.fullmatch("[a-f0-9]{64}", value) and len(set(value)) > 1


def relative(base, name):
    require(isinstance(name, str) and re.fullmatch(r"[\w./ -]+", name)
            and not name.startswith(("/", "-", "." + ".")) and ".." not in name.split("/"),
            f"非法相对路径 {name}")
    path = base / name
    require(path.resolve().is_relative_to(base.resolve()) and path.is_file() and not path.is_symlink(),
            f"缺少文件或路径超出目录 {name}")
    return path


def git(root, *args):
    return subprocess.check_output(["git", "-C", str(root), *args], text=True, encoding="utf-8").strip()


def contract(root, path):
    data = read(path)  # JSON is a subset of YAML 1.2
    require(data["version"] == 1 and type(data["technical_review"]) is bool, "不支持的基线格式")
    for key in ("scope", "environment"):
        require(re.fullmatch("[a-zA-Z0-9_-]+", data[key]), key)
    require(type(data["trees"]) is list and data["trees"] and
            all(re.fullmatch(r"[\w][\w.-]*", t) for t in data["trees"]), "产品目录必须为仓库根下的目录或文件")
    source = relative(path.parent, "REQUIREMENTS.md")
    text = source.read_text(encoding="utf-8-sig")
    ids = re.findall(r"^## ([A-Z][A-Z0-9_-]*) ", text, re.M)
    require(ids and len(ids) == len(set(ids)), "需求必须逐项编号且不重复")
    require(sorted(c["id"] for c in data["cases"]) == sorted(ids), "需求与验收编号未一一对应")
    for c in data["cases"]:
        require(c["title"].strip() and c["check"].strip() and type(c["expect"]) is dict and
                c["expect"] and all(type(v) is bool for v in c["expect"].values()), c["id"] + " 缺少可判定条件")
        require(type(c["proof"]) is list and c["proof"] and set(c["proof"]) <= {"screenshot", "record"},
                c["id"] + " 未指定证据")
    inputs = [path, source, *[relative(root, p) for p in data["standards"]]]
    for p in inputs:
        require(p.resolve().is_relative_to(root), "验收依据必须在仓库内")
    hashes = {p.resolve().relative_to(root).as_posix():
              hashlib.sha256(p.read_bytes().replace(b"\r\n", b"\n")).hexdigest() for p in inputs}
    return data, digest(hashes), list(hashes)


def source_key(root, data, inputs):
    dirty = git(root, "status", "--porcelain", "--untracked-files=normal", "--",
                *data["trees"], *inputs)
    require(not dirty, "产品或验收基线尚有未提交改动，不能复用旧版本凭据")
    trees = {t: git(root, "rev-parse", "--verify", "HEAD:" + t) for t in data["trees"]}
    for name in inputs:
        git(root, "rev-parse", "--verify", "HEAD:" + name)
    return digest(trees)


def evaluate(data, observations):
    require(type(observations) is dict, "缺少实测数据")
    require(not set(observations).difference(c["id"] for c in data["cases"]), "存在未登记的检查项")
    issues = []
    for c in data["cases"]:
        facts = observations.get(c["id"], {})
        require(type(facts) is dict and not set(facts).difference(c["expect"]), c["id"] + " 实测字段不符")
        bad = [k for k, v in c["expect"].items() if k in facts and facts[k] is not v]
        missing = [k for k in c["expect"] if k not in facts]
        state = "FAIL" if bad else "MISSING" if missing else "MATCH"
        note = "，".join(s for s in ("不符 " + ",".join(bad) if bad else "",
                                   "未核实 " + ",".join(missing) if missing else "") if s)
        print(f"{state} {c['id']} {c['title']} {note}".rstrip())
        if bad or missing:
            issues.append(c["id"])
    return issues


def known_regressions(root, data):
    # Narrow signatures stop previously accepted mistakes even behind a green test run.
    findings = []
    for rule in data.get("reject", []):
        path = root / rule["file"]
        require(rule["id"] in {c["id"] for c in data["cases"]}, "反例编号未登记")
        if path.exists():
            code = relative(root, rule["file"]).read_text(encoding="utf-8-sig")
            if rule["contains"] in code:
                findings.append(rule["id"])
                print("REGRESSION", rule["id"], rule["reason"], rule["file"])
    return findings


def target(doc):
    return digest({k: v for k, v in doc.items() if k != "reviews"})


def outside(root, path):
    resolved = path.resolve()
    require(not resolved.is_relative_to(root) and not path.is_symlink(), "原始验收证据必须在产品仓库外")
    return resolved


def identity(name):
    value = name.strip().casefold()
    require(re.fullmatch(r"[\w.@/-]+", value), "每个实现者和审查者使用独立标识，多人用数组")
    return value


def authors_of(doc):
    names = doc["author"] if isinstance(doc["author"], list) else [doc["author"]]
    require(names, "缺少开发者")
    return {identity(name) for name in names}


def evidence_file(root, base, ref, kind):
    require(set(ref) == {"path", "sha256"} and is_sha(ref["sha256"]), "证据索引不完整")
    path = outside(root, relative(base, ref["path"]))
    require(0 < path.stat().st_size <= 32 * 1024 * 1024 and sha(path) == ref["sha256"],
            f"{path.name} 证据摘要不匹配或文件过大")
    if kind == "screenshot":
        content = path.read_bytes()
        require(len(content) > 100 and ((content.startswith(b"\x89PNG\r\n\x1a\n") and
                content[12:16] == b"IHDR" and content[-8:-4] == b"IEND") or
                (content.startswith(b"\xff\xd8\xff") and content.endswith(b"\xff\xd9"))),
                f"{path.name} 需要原始 PNG/JPEG 截图")
    return path


def proof_bundle(root, data, path, doc, phase, source, policy):
    require(doc["source"] == source and doc["policy"] == policy, "验收版本或基线不一致")
    env = data["environment"] if phase == "verify" else "CANDIDATE"
    require(doc["environment"] == env and doc["phase"] == phase, "不能混用候选和部署后证据")
    for key in ("run", "version"):
        require(doc[key].strip() and doc[key].strip() == doc[key], "缺少执行标识或版本")
    required = {c["id"] for c in data["cases"]}
    require(set(doc["proof"]) == required, "证据与需求不一一对应")
    for c in data["cases"]:
        key = c["id"]
        proofs = doc["proof"][key]
        require(set(proofs) == set(c["proof"]), key + " 证据类别不完整")
        for kind, ref in proofs.items():
            item = evidence_file(root, path.parent, ref, kind)
            if kind == "record":
                row = read(item)
                require(row["source"] == source and row["run"] == doc["run"] and row["environment"] == env
                        and row["case"] == key and row["observed"] == doc["observations"][key]
                        and row["receipt"].strip() and row["timestamp"].strip(), key + " 缺同版本操作回执")
    roles = ["product"] + (["technical"] if data["technical_review"] else [])
    identities = authors_of(doc)
    mark = target(doc)
    for role in roles:
        review = read(evidence_file(root, path.parent, doc["reviews"][role], "review"))
        who = identity(review["reviewer"])
        require(who and who not in identities and review["role"] == role and review["target"] == mark
                and review["verdict"] == "PASS" and review["blockers"] == [] and review["notes"].strip(),
                f"{role} 未独立复审、存在阻断项或复审版本不符")
        if role == "product":
            require(review["black_box"] is True and set(review["cases"]) == required and
                    all(v == "PASS" for v in review["cases"].values()), "黑盒逐项验收未通过")
        identities.add(who)
    return mark


def candidate_receipt(doc, mark):
    return dict(schema=1, source=doc["source"], policy=doc["policy"], proof_digest=mark,
                version_digest=digest(doc["version"]), run_digest=digest(doc["run"]),
                review_digest=digest(doc["reviews"]), cases=sorted(doc["observations"]),
                bundle_digest=digest(doc), observations=doc["observations"])


def check_receipt(receipt, source, policy, data):
    fields = {"schema", "source", "policy", "proof_digest", "review_digest", "cases",
              "bundle_digest", "observations", "version_digest", "run_digest"}
    require(set(receipt) == fields and receipt["schema"] == 1 and receipt["source"] == source
            and receipt["policy"] == policy and receipt["cases"] == sorted(c["id"] for c in data["cases"])
            and all(is_sha(receipt[k]) for k in ("proof_digest", "review_digest", "bundle_digest", "version_digest", "run_digest")),
            "缺少同版本验收回执，或回执含未允许的字段")
    require(not evaluate(data, receipt["observations"]), "回执含缺失或未通过的检查项")


def run(args):
    root = Path(args.root).resolve()
    config = relative(root, args.contract)
    data, policy, inputs = contract(root, config)
    print("验收基线", data["scope"], len(data["cases"]), policy)
    if args.action == "freeze":
        require(args.lock, "请提供独立的 --lock 保存位置")
        lock = Path(args.lock).resolve()
        require(not lock.is_relative_to(root), "锁文件要保存在产品仓库之外")
        with lock.open("x", encoding="utf-8") as out:
            json.dump({"scope": data["scope"], "policy": policy}, out, indent=2)
            out.write("\n")
        print("已固定基线", lock)
        return
    if args.action in ("release", "verify", "review-target") or args.lock:
        require(args.lock, "请指定开发前的 --lock 基线")
        lock = Path(args.lock).resolve()
        require(not lock.is_relative_to(root) and read(lock) == {"scope": data["scope"], "policy": policy},
                "基线已变化，暂停交付并核对原始授权")
    if args.action == "plan":
        for c in data["cases"]:
            print(c["id"], c["check"])
        return
    regressions = known_regressions(root, data)
    if args.action != "fingerprint":
        require(args.evidence, "请用 --evidence 指定本次验收证据")
    if args.action == "diagnose":
        issues = evaluate(data, read(root / args.evidence)["observations"])
        print("反向检查，不构成放行依据")
        require(not (issues or regressions), "差异或证据不足 " + ", ".join(sorted(set(issues + regressions))))
        return
    source = source_key(root, data, inputs)
    print("候选内容", source)
    if args.action == "fingerprint":
        return
    require(not regressions, "仍存在已知回归 " + ", ".join(regressions))
    if args.action == "ci":
        check_receipt(read(relative(root, args.evidence)), source, policy, data)
        print("回执结构与版本一致，原始证据仍须在发布环境核实")
        return
    path = outside(root, root / args.evidence)
    doc = read(path)
    issues = evaluate(data, doc["observations"])
    require(not issues, "差异或证据不足 " + ", ".join(issues))
    if args.action == "review-target":
        print("复审对象", target(doc))
        return
    mark = proof_bundle(root, data, path, doc, args.action, source, policy)
    if args.action == "release":
        if args.receipt:
            receipt = candidate_receipt(doc, mark)
            destination = root / args.receipt
            with destination.open("x", encoding="utf-8") as out:
                json.dump(receipt, out, indent=2, sort_keys=True)
                out.write("\n")
        print("候选证据检查通过，发布仍受项目授权、测试和复审要求约束")
    else:
        require(args.receipt, "缺少部署前回执")
        receipt = read(root / args.receipt)
        check_receipt(receipt, source, policy, data)
        require(args.candidate, "缺少部署前候选原始证据 --candidate")
        original = outside(root, root / args.candidate)
        candidate = read(original)
        require(not evaluate(data, candidate["observations"]), "候选观测有偏差")
        old_mark = proof_bundle(root, data, original, candidate, "release", source, policy)
        require(receipt == candidate_receipt(candidate, old_mark), "候选原件与回执不一致")
        require(authors_of(candidate) == authors_of(doc), "候选与部署实现者名单不一致")
        require(doc["version"] == candidate["version"] and doc["run"].casefold() != candidate["run"].casefold(),
                "部署版本与候选不同或复用了候选运行编号")
        deployed = read(evidence_file(root, path.parent, doc["deployment"], "record"))
        require(deployed["source"] == source and deployed["version"] == doc["version"] and
                deployed["environment"] == data["environment"] and deployed["run"] == doc["run"]
                and deployed["candidate"] == receipt["bundle_digest"] and deployed["release_id"].strip()
                and deployed["ready"] is True, "缺少目标环境同一版本部署和就绪回执")
        print("部署后证据检查通过，需由主控核对实际回执真实性")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("freeze", "plan", "diagnose", "fingerprint", "review-target", "release", "ci", "verify"))
    parser.add_argument("--root", default=".")
    parser.add_argument("--contract", required=True)
    parser.add_argument("--evidence", help="本次验收提供的实际证据文件")
    parser.add_argument("--receipt")
    parser.add_argument("--lock")
    parser.add_argument("--candidate")
    try:
        run(parser.parse_args())
    except (ValueError, KeyError, TypeError, AttributeError, OSError, subprocess.CalledProcessError) as exc:
        print("BLOCKED", exc, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
