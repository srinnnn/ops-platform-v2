"""Project-local checks for the controlled review path, never a release authority."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import subprocess
import unicodedata

from governance_receipts import validate_receipts
from public_tree import REFERENCE


CATALOG = "governance/core-catalog.json"
ROOT = Path(__file__).resolve().parents[1]
COVERAGE = {
    "commit": "609c3fa354cc2f7880483d016bc47a812ca0b216",
    "path": CATALOG,
    "sha256": "92f48fa1a844f539d00b3aa21469d7ab9f9dd059a22dcfe9e6cb93bcbdb21479",
}
# Approved projects are anchored by real directories under the immutable catalog
# revision. Resolve their names in history, never from a self-reported receipt.
RETAINED_TREES = (
    "9b4c1e91dac18a8f3fe75cea918e13ebadef5808",
    "6db43fedb410d4a56aa680fea64820e0c378f02a",
    "53ef75c5edd48590bc38e88c8acc8e402dbac43c",
)
SCOPE_BASE = "3e5d61e19b480bad0723fe6b763665c0b69dac61"
SCOPE_FILES = {
    CATALOG, "docs/CORE-GOVERNANCE.md", "scripts/core_governance.py",
    "scripts/test_core_governance.py", "scripts/test_governance_receipts.py",
}
# Only the frozen transitions may span projects. Never allow new edits to their paths.
PROFILE_BASE = "2dfd1bd92632af58a82db5a2fc79aa637bee3382"
PROFILE_SOURCE = "3e9cae980c207ff8b5e8cd4ef92ace2c975f7ca0"
PROFILE_ORIGINALS_SHA256 = "090fbd25c92e57866a57d52fd5c47bd69329851eec0a2dddcc40c23016358c94"
PROFILE_CHECKS = {
    "scripts/core_governance.py", "scripts/test_core_governance.py",
    "governance/public-platform-candidate.json", "docs/CORE-GOVERNANCE.md",
}
PLUGIN_BASE = "760ca6373ae14b7dbd98e717c29c45b8a9fdf2d6"
PLUGIN_SOURCE = "88f7b8879b26cd7b4771891933237d7894e06dca"
PLUGIN_ORIGINALS_SHA256 = "e6e123421467eabfc49b47a093d6d24c35906f19f8124c0fa43d187420896e58"
PLUGIN_DOCS_SHA256 = "2b03a4905d3e28b1df376cd40cc7e3a6f804e562674a78df72fae05c1c20b569"
DESKTOP_BASE = "fc15c10c379ba019dc12e81c402e7c974643fed0"
DESKTOP_SOURCE = "43cb689334852c21104c8893ab0975b3653b8413"
DESKTOP_ORIGINALS_SHA256 = "7de76cf8abe1fc3078ac10a0ddaf21b66ed1fd8a93b1ae55191b52e1af86ec56"
DESKTOP_HISTORY_SHA256 = "61ba2d0b5b2c812f65325f8e9d430be3655dce4869d336bcaca2eb2134579e4d"
DESKTOP_TESTS_SHA256 = "5a5013e0f6ef069c8e4f4ebf1f3f3be8c22e6ad52946fbabaa5db98c66dfef69"
DESKTOP_DOCS_SHA256 = "2def4e7113fc30cd07eae15746c0ad8ee6e9b68299c58b0afeb69ab00681da71"
TOOL_BASE = "7cb5276b7ccb335e95204a676e12ec134943dd4c"
TOOL_SOURCE = "9ccc2378016c64a25e626feba848c5850543e6fd"
TOOL_BEFORE_SHA256 = "2dd934e22876c041ed9d998853af9f60eb91cceadc79e3da881e9b710cbc8615"
TOOL_HISTORY_SHA256 = "6b9772a5744a65e384d407730c1a6f859629b600b7561e12b2edcd83b4610d2f"
TOOL_REMOVED_SHA256 = "c0839b00e9c025b48134d7a3f807c995ca38c9c7240a519a4310fcfb853fa87d"
TOOL_RESULT_SHA256 = "26fec24b067f1fa40472bc58a0e08d7dd800d111f042cc03cfeb8b06e4e51a1b"
SERVICE_BASE = "e8c03c406fa2876a7372b31d23b0d8633e76ccf5"
SERVICE_SOURCE = "1e5a424be35782685c81a75017eb3e7603f2ebd5"
SERVICE_BEFORE_SHA256 = "6a43710c0744626ea93ce655008b640ec3181b74cf4d90148656b5baff3f3201"
SERVICE_HISTORY_SHA256 = "4367ed2abbe97339e7d99d325d3c70bc251cab8651c862b1aa1daafe4ff57ff7"
SERVICE_REMOVED_SHA256 = "c03c7fadb01da241f6d4c28bd89b46c1cd006913ffafba281feb4c968032e0fc"
SERVICE_RESULT_SHA256 = "79650f7755e4fe79b36681c3c0033d9e15a3ce0bfc5dc96d1bda8f022015eea7"
DAILY_BASE = "d988dd04c17f629c8c5d39a0dc6025058760c212"
DAILY_SOURCE = "094735193768eaa00c79d89d7aeabc6d1d50e091"
DAILY_BEFORE_SHA256 = "dda6abe5400b622803a62fe71ef7508f20b34f7acac0384dd5c82d00e4760c66"
DAILY_HISTORY_SHA256 = "0967eb7b53ce458a84ca359fa3a5001578ceda33e3c92b2f52be094378c900fc"
DAILY_REMOVED_SHA256 = "2061da1d8408ee5cfc33bc1c7fcb067e8edacb00e31b0754c280878a736ce45e"
DAILY_RESULT_SHA256 = "27424417e500297c9319e1fe173569a423bd60a95c433e1b4eb356c2d0ccdb63"
SUMMARY_BASE = "b896fead3e71169f9a5e025746d1072d386d9cd4"
SUMMARY_SOURCE = "4e9ab5c122abc31d58d5331388e6cf651851e68a"
SUMMARY_BEFORE_SHA256 = "a6a7be74faca09ac13b58950ea524b745bbb75f1f3df766e30830e0c2efe7e27"
SUMMARY_RESULT_SHA256 = "98c4bb0f55d3a3d62672edf85115cea143d1298b4a68ebff04dbbb29e328192a"
REPORT_BASE = "e9f0602f6202f9d658aec6f91f7b7892aef2c754"
REPORT_SOURCE = "6e4f472f8ac0c59f69ea52ba9a7716213f080054"
REPORT_BEFORE_SHA256 = "09ee966df972373c91c4f60d5217b6a089b48d3b470201b9531af343943bff0e"
REPORT_HISTORY_SHA256 = "f379669ecec5fbf2b96167310139346066cb250970b7f6451407266fd8113b3b"
REPORT_REMOVED_SHA256 = "6c52b4f98c87e6c3b48350c1756a23f14466e102d887467deb9db71106f92dbb"
REPORT_RESULT_SHA256 = "2133d814851c190d53c0aa9fdefb3b4d825b89f07ddfb3c4f3d2f8638e83d493"
READBACK_BASE = "2461c58c1584514a47519e754ca34f3e53df6b6f"
READBACK_SOURCE = "c50f34db4c04dff211cfc3f02f5f14b39664dea1"
READBACK_BEFORE_SHA256 = "a9990e9482c5b0fba11b4019b2b968078f01936af01ae7abb25b9db2d429600c"
READBACK_RESULT_SHA256 = "b8fcc36e3a5a309f709de40dcb933df2281d6b473e7a8e569a48f72e406b97df"
ASSEMBLY_BASE = "e417ef87fb49d2a332a533bf7c227dbdccb044c5"
ASSEMBLY_SOURCE = "1104d17fa9d2a2c119b6870760d77a5b691b8220"
ASSEMBLY_HISTORY_SHA256 = "bf0f8ebbb51ee487d0c04a02edc7bff104d19d67333c0d8845437c86e67c0199"
ASSEMBLY_BEFORE_SHA256 = "5bc918428284c375dbaf7ca75fac52c37e466d0ff65b84b414d01abc92658b03"
ASSEMBLY_RESULT_SHA256 = "021102f47ce459e857565ea3872540028f66f3b33ba705815234794fe484f342"
TEMPLATE_BASE = "60beb188f4c80c54ec33a9f03acc9ace79bdfd01"
TEMPLATE_SOURCE = "8ba479be3178d8932bedb462a4cfc1d10b2ae0be"
TEMPLATE_HISTORY_SHA256 = "77d886340938777eebef2a3df845111c7a92970a817f90214f3b79b198c04e15"
TEMPLATE_BEFORE_SHA256 = "55d61b8d6a84c19b0b2dde9c51151b8158a1dbfa14cb22f24667848c28e4adc4"
TEMPLATE_RESULT_SHA256 = "9b95dddf827156b2abe89fee606315ef1e7c2053ad88b996a3f8ea41cb28d549"
PREVIEW_BASE = "bf8927f8fe72a16fd1b1b549c8dee833def3c327"
PREVIEW_SOURCE = "641a05f699bacbe7a584fbaac4dcf29875f9366d"
PREVIEW_HISTORY_SHA256 = "173aa455b33f275407027ad547da2e76855ffe7f74ca23ac9acf87ed63d98c2e"
PREVIEW_BEFORE_SHA256 = "59e06d7ae4aab29bc68848e8c06c8a5c2c532450d58f528fc93115d80dd9d903"
PREVIEW_REMOVED_SHA256 = "3b55d4dcf145b38690ba22dabf1acd437f2d62854f010db830da3714ba0dcb49"
PREVIEW_RESULT_SHA256 = "037ad667d5f467a61ffa9fe1c13bb6455e849c6f2401add8d817d34663cf3277"
ADAPTER_BASE = "1289dff13c6b266ab6204e453ff15302e7a54d70"
ADAPTER_SOURCE = "5b96bbfdb847faf50169c6cb2b8139a3ca9f49cf"
ADAPTER_HISTORY_SHA256 = "0daad60914fe7929e334b7731cc64411ba993f551f838b7690d41ed667e95d21"
ADAPTER_BEFORE_SHA256 = "eb3a3092f6fce9a660c64d5a8f9247ce840cf8dda52073cbcb88239bcbd5be11"
ADAPTER_RESULT_SHA256 = "65db56e016313e705b4e8487500168aaafb74b30c72b5aff54f1f7ba05006ecc"
CONTRACT_BASE = "950ec1cc54e3413597019c96fd258ec8aab10b65"
CONTRACT_SOURCE = "0a24780ebe73b7ba729394dcd3e9cbf6e9ebfbe8"
CONTRACT_BEFORE_SHA256 = "16bf3d422919d48540736b5bd63141b3f036e08ca42b3b9d616c28b24fd679e7"
CONTRACT_REMOVED_SHA256 = "8361084ed218cdf8a2e31edf3c6fe4f494a4e06d572279064004d56d13c0be71"
CONTRACT_RESULT_SHA256 = "152e367cc61a4a4304a13d97b9db98eec44c8f80c8468de2303b2699cb515d8f"
ROSTER_BASE = "e03331b2393ad8e5ec0ebb367a05d502cd4fa518"
ROSTER_SOURCE = "27f299f34819756ba2bd870764a03d8cf6e89f9d"
ROSTER_HISTORY_SHA256 = "1fa1169634caf5ca151ae1d16e7b95aabde362dd0536edaed95b548fd3400c5b"
ROSTER_BEFORE_SHA256 = "1e596b9f7d37fb8b6007d5058cecb7d8beeec220da0eb69046d7cda2ce692694"
ROSTER_REMOVED_SHA256 = "131dec4298e0914be4dfbc4e4265507c5a5af5abc3356287b8e2b94d2adc258c"
ROSTER_RESULT_SHA256 = "4b3a7e2b9c456250c538827a1bc50a61e07a380cdf80933244c7894f0adb2893"
REFERENCE_BASE = "e1d5de40c72bed498730b6face31d876960e9373"
REFERENCE_SOURCE = "a62d7b3495f2055cce6df2357a577248a2dbee60"
REFERENCE_BEFORE_SHA256 = "1fc9e8d4b3f6ce8d4b081e9fbc8e6cbcff079bb70bbbc8eeb9925ff69b9ef500"
REFERENCE_REMOVED_SHA256 = "d63f74a90edc56194d397b1e3f04fd3d4a99068a84d3f9d715448214fa7ffd33"
REFERENCE_RESULT_SHA256 = "97cc51f642b3f266db6ffd523b79b0ec1117db3cd730937a246fa3a842dd059a"
LEDGER_BASE = "a03320cd8396544bbabb2a4cd17c918ec2729af2"
LEDGER_SOURCE = "62e1e4bf56a7a9e5f06d08acae24f52831ee4784"
LEDGER_BEFORE_SHA256 = "2ebe971e3feed4bbfb6aa51cd59d52724113140a391d73e0c36e9c0e02bc98f2"
LEDGER_REMOVED_SHA256 = "ede2f01d4649c549b6290e49f541e15e975ffe34d659085f2280f0f6c6f016ad"
LEDGER_RESULT_SHA256 = "5fd94e685760f88796038f0285d2f078d6787d9f26973625d96bd5647f249f63"
REUSE_BASE = "61beafeebb58184723c499db0097033a3f98418f"
REUSE_SOURCE = "9a8c5a1c7eef0e7d0caed6dbf3361269430f99f2"
REUSE_BEFORE_SHA256 = "6748796b9835ac04892f96b6b1ad7fe2ab6e708d0758758f8da1dca2fc986d6e"
REUSE_RESULT_SHA256 = "89913e59e84bbbab8cb41d9dc26611e9bb772926b2701e61e6ca6b3466d5fc7d"

FIXTURE_SOURCE = "dc528bd04dc4d55b21685f04056ac23ee9e3efa4"
FIXTURE_RESULT_SHA256 = "d434c41ae557c4eab87009e5277af227af0471758da8a5f96d01cb0230f7d993"

# Every removal must be an intact original from the fixed main snapshot.
# Each pair of commits separately binds the previous and the resulting contents.
CLEANUP_BATCHES = (
    ("490d1fa3d0e90915061012e60d2b61625d000616", "c9e7ef165e39bb6341c03a82bd856abb34ec4cf3", 7, 3,
     "7c001a4720bcb35b447b03b1107971c36e8c88d592789f854038f66d690bd26a",
     "38e4b144d6d2052d7d6adbe8d0857a851f95852f77a8657b1a0d2163a0a85eee",
     "b2a5898b295653d21fb7dace7d1ce7121c6933743ce86e881b1262c63b1da4e4"),
    ("e7fb65e9e40021082fdd0d53152034abc54cfffd", "8deddfde511d304eb3cb8c019fcb382e2a4e7134", 9, 9,
     "27cf21aa6d05c2fab36b60ff28120cfbbe25666574adc992f75b42687225ee49",
     "b01492f680ce86532e666e72275099b0d49816b6062ee717cee32a003df222ba",
     "70be2015a3e03648fd0c8ebe6dd8b984c819f118876bc7533ae7b8fbf85478a5"),
    ("4b4c64ef2eea5fe7561cbb9f8ee384d7a883ee31", "dc528bd04dc4d55b21685f04056ac23ee9e3efa4", 8, 14,
     "b7921b89d95de971051926bf75b30de3ce34bca0767d645a6a82d200829bf5ac",
     "f348b39c08017f794b16e17be939ae8c4dc46609bb3496f3950d357a6855d679",
     "bbc34770372c3d457a85604ca8c62f29c0c5295bf82a0cea4da22dc4eb352908"),
    ("8ccd6478027a2fc714f890ac2d5608d3f9928e59", "12e5e25f2799740691d196fdc90ad17c36e7d7bf", 0, 5,
     "3df3b0b5e9a544642edc228e25e22104f4667bb0b25ddefa0d002f65943a7b41",
     "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a",
     "64fd60278758970a21cd23b33cb5d1a13b4fcdaf6ebd752ccd2abf721730f488"),
    ("1675bc5c2379bda4606941863f1b46562d7fa1b1", "7ef04c04d48effe8b67f13ef241470645cd38be5", 1, 32,
     "81a874db67fc4200a7b2869fbc417dde483f07858ef71578dd2a7cb2577c622e",
     "23f2a1a8e1e853d22b0c90811e291ebf4f09fec3ce0485bb04fe486ce1fdea7a",
     "c1ac56cbb681d91529ee8acb33a61363789db4dff4b55bdef7d48450285a48cd"),
    ("a9aac3d84435813d118d8eab0da4592b93486882", "752c3940b64604701aacd92b06b29b5c3f1e9c3e", 0, 3,
     "6242cd1fd49b52019b62ae6023d2a5334e13251b81db1e76b33a6dd2f99c8a74",
     "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a",
     "2cb7022eeea431edb0d46d1fce50383a857c08841ca991c932fc9626ddf180b0"),
)
EXTRACTION = "6a2b96ffbfddc1a20882378794f47ce437c8834e"
CLEANUP_BRANCH = "codex/core-governance"
CHECK_FILES = {
    CATALOG, "docs/CORE-GOVERNANCE.md", "governance/public-platform-candidate.json",
    "scripts/check_governance.py", "scripts/core_governance.py", "scripts/test_core_governance.py",
    "scripts/check_delivery_source.py", "scripts/test_public_delivery_source.py",
}


def _original(path):
    try:
        raw = subprocess.check_output(
            ["git", "--no-replace-objects", "-C", str(ROOT), "cat-file", "blob",
             COVERAGE["commit"] + ":" + path], stderr=subprocess.PIPE,
            env={**os.environ, "GIT_NO_LAZY_FETCH": "1", "GIT_TERMINAL_PROMPT": "0"})
    except subprocess.CalledProcessError:
        raise ValueError(f"须从固定历史取回完整原件 {path}") from None
    if not raw:
        raise ValueError(f"历史原件为空 {path}")
    return raw


def _coverage():
    raw = _original(CATALOG)
    if hashlib.sha256(raw).hexdigest() != COVERAGE["sha256"]:
        raise ValueError("历史登记与经核实的原件不一致")
    return json.loads(raw)


HISTORY = _coverage()
BRANDS = {name: set(scopes) for name, scopes in HISTORY["brands"].items()}
EXT = HISTORY["consumers"]["plugin"].removesuffix("extension/manifest.json")
PUBLIC_PLUGIN = "frontend/public-extension/"
SHARED = {
    "core": "backend/internal/core/grant_validity_test.go",
    "plugin": PUBLIC_PLUGIN + "test/test_release.py",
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
    "p4": "functions/p4/platform.py", "plugin": PUBLIC_PLUGIN + "extension/manifest.json",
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
    ".github/workflows/migration.yml", "docs/DEVELOPMENT.md",
    ".srin/tasks/local-acceptance/REQUIREMENTS.md",
    ".srin/tasks/local-acceptance/ACCEPTANCE.yaml",
}
SDK = re.compile(r"(?:^|[/._-]|core|business|brand|plugin)sdk(?:v?\d+)?(?:[/._-]|$)", re.I)
# Flag new brand literals, comparisons and compiled-in mappings in Core.
# Existing lines in the trusted base are grandfathered, not copied into a whitelist.
BRAND_NAMES = {word: name for name, scopes in BRANDS.items() for word in {name, *scopes}}
# The joint project key combines a short alias with the second scope.
for project, scopes in BRANDS.items():
    for scope in scopes:
        if len(scopes) > 1 and project.endswith(scope):
            BRAND_NAMES[project.removesuffix(scope)] = project
BRAND_WORD = "|".join(map(re.escape, sorted(BRAND_NAMES, key=len, reverse=True)))
JOINT = "|".join(re.escape(s) for scopes in BRANDS.values() if len(scopes) > 1 for s in scopes)
BRAND_COMPARE = re.compile(
    rf"""(?ix)
    \b\w*(?:brand|shop)(?:id|code)?\b\s*(?:==|!=|:)\s*(?:["\x60][^"\x60]+["\x60]|[1-9])
    | ["\x60][^"\x60]+["\x60]\s*(?:==|!=)\s*(?:\w+\.)*\w*(?:brand|shop)(?:id|code)?\b
    | \b(?:{BRAND_WORD})\w*(?:brand|shop|toolkit|application|app)\w*\b
    | ["\x60](?:{BRAND_WORD}|(?:{JOINT})0s01|sit-(?:{BRAND_WORD})-review)["\x60]
    | \b(?:case|if|switch)\s+[^\n]*\b(?:{BRAND_WORD})\b
    """)
PRODUCT = ("frontend/frontend/src/", EXT, PUBLIC_PLUGIN, "backend/internal/core/", "functions/")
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


def retained_scopes():
    listing = _git(ROOT, "ls-tree", "-z", COVERAGE["commit"] + ":functions/p4/tools")
    selected = {}
    for row in listing.rstrip("\0").split("\0"):
        meta, name = row.split("\t", 1)
        mode, kind, oid = meta.split()
        if oid not in RETAINED_TREES:
            continue
        project = BRAND_NAMES.get(name)
        if (mode != "040000" or kind != "tree" or project not in BRANDS
                or oid in selected or project in selected.values()):
            raise ValueError("保留原件与历史项目无法一一对应")
        selected[oid] = project
    if set(selected) != set(RETAINED_TREES) or len(selected) != 3:
        raise ValueError("三个项目的固定原件目录不齐")
    active = set().union(*(BRANDS[project] for project in selected.values()))
    if len(active) != 4:
        raise ValueError("保留项目须分别核实四个范围")
    return active


def required_cases():
    """Minimum observations only. The independent plan can add business cases."""
    active = retained_scopes()
    archive = _git(ROOT, "rev-parse", COVERAGE["commit"] + "^{tree}").strip()
    retired = set().union(*BRANDS.values()) - active
    if len(retired) != 5:
        raise ValueError("须逐项核实五个暂缓范围")
    result = {scope: {"function": "result=verified", "history": "current=readable",
                      "denial": "access=denied,writes=0", "recovery": "original=retained,duplicates=0"}
              for scope in active}
    for scope in retired:
        result[scope] = {"entry": "visible=0", "invoke": "access=denied,started=0,writes=0",
                         "package": "included=0", "original": "tree=" + archive}
    return result


def _business_observation(scope, observed):
    if not isinstance(observed, str):
        return False
    valid = re.fullmatch(re.escape(scope) + r"/[\w.-]+=([^\r\n=]+)", observed)
    if not valid:
        return False
    value = unicodedata.normalize("NFKC", valid[1]).strip()
    placeholder = (r"(?:pass(?:ed)?|ok|success|fail(?:ed)?|error|n/?a|skip(?:ped)?|"
                   r"not[ _-]*(?:run|tested|executed)|pending|todo|true|false|null|none|"
                   r"通过|成功|失败|未执行|未运行|未测试|未验收|跳过|待验|不适用|已完成)")
    if re.search(r"未执行|未运行|未测试|未验收|跳过|不适用|待验", value):
        return False
    return (any(ch.isalnum() for ch in value) and valid[1] == valid[1].strip()
            and not re.match(placeholder + r"(?:[\W_]|$)", value, re.IGNORECASE))


def check_scope_cases(expected):
    for scope, required in required_cases().items():
        cases = expected.get(scope)
        if not isinstance(cases, dict) or any(cases.get(k) != v for k, v in required.items()):
            raise ValueError(f"{scope} 缺少本轮必验用例或预期不符，请按保留或暂缓范围逐项核实")
        if "function" in required:
            if not _business_observation(scope, cases.get("business")):
                raise ValueError(f"{scope} 需要独立登记该范围的业务指标与实测值")
        elif "function" in cases or "business" in cases:
            raise ValueError(f"{scope} 暂缓范围不得登记成功执行业务")


def validate_catalog(root):
    data = _read(root / CATALOG)
    _keys(data, {"version", "project", "maintenance", "reference", "agent", "memory",
                 "catalog", "capabilities", "consumers", "smoke", "coverage", "retained_trees"}, "中台目录")
    if (data["version"], data["project"], data["maintenance"], data["agent"],
            data["memory"], data["catalog"]) != (
            2, "core", "main", "AGENTS.md", ".srin/MEMORY.md", "docs/SDK-INVENTORY.md"):
        raise ValueError("中台 Agent、记忆、维护分支或能力目录错误")
    if data["reference"] != REFERENCE:
        raise ValueError("请核实本批登记的来源版本")
    _keys(data["capabilities"], set(CAPABILITIES), "中台职责")
    if data["consumers"] != CONSUMERS:
        raise ValueError("调用方入口与本批基准不符")
    if data["smoke"] != SHARED:
        raise ValueError("中台、项目或插件冒烟入口与本批基准不符")
    if data["coverage"] != COVERAGE:
        raise ValueError("不得替换历史名录、范围或测试登记")
    if data["retained_trees"] != list(RETAINED_TREES):
        raise ValueError("不得从当前候选替换保留项目")
    retained_scopes()
    original = _coverage()
    legacy_paths = {original["consumers"]["plugin"], original["smoke"]["plugin"]}
    for tests in original["brands"].values():
        legacy_paths.update(tests.values())
    for path in sorted(legacy_paths):
        _original(path)
    paths = [data["agent"], data["memory"], data["catalog"], *data["consumers"].values(),
             *data["smoke"].values()]
    for name, pair in data["capabilities"].items():
        prefix = CORE_PREFIX + CAPABILITIES[name]
        if pair != [prefix + ".go", prefix + "_test.go"]:
            raise ValueError(f"{name} 需登记本职责的中台实现和测试")
        paths.extend(pair)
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
    # The historic extension directory is shared, not owned by a single project.
    name = path.removeprefix(EXT)
    name = re.sub(r"(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])", "_", name)
    return {BRAND_NAMES[word] for word in re.split("[^a-z0-9]+", name.lower()) if word in BRAND_NAMES}


def check_scope(branch, paths, *, cleanup=False):
    owners = set().union(*(_owners(p) for p in paths))
    if len(owners) > 1:
        raise ValueError(f"同一变更涉及多个品牌 {sorted(owners)}，请拆回各自项目")
    for path in sorted(paths):
        if ((SDK.search(path) and (not path.endswith(".md") or path.lower().startswith("sdk/")))
                or path.startswith("backend/cmd/openapi/") or path == "backend/docs/openapi.json"):
            raise ValueError(f"{path} 涉及公共 SDK，请先说明现有接口缺口并提交负责人逐项审批，普通检查不签发批准")
        if (branch == CLEANUP_BRANCH and path not in PROJECT_FILES
                and not (cleanup and path in MODULE_CHECKS)
                and not path.startswith(".srin/tasks/core-governance/")):
            raise ValueError(f"{path} 超出本次中台治理范围，请退回对应项目")
        if branch.startswith("brand/"):
            brand = branch.split("/", 1)[1]
            if brand not in BRANDS or _owners(path) != {brand} or path.startswith(CORE_PREFIX):
                raise ValueError(f"{path} 不属于品牌分支 {branch} 的可写范围，请核实归属")


def _git(root, *args):
    return subprocess.check_output(["git", "--no-replace-objects", "-C", str(root), *args], env=os.environ).decode("utf-8")


def _names(root, *args):
    return set(filter(None, _git(root, *args, "-z").split("\0")))


def _originals_digest(before, paths):
    originals = {p: before[p] for p in paths}
    raw = json.dumps(originals, sort_keys=True, separators=(",", ":")).encode()
    return hashlib.sha256(raw).hexdigest()


def _check_plugin_batch(history, before, after):
    """Permit only the archived extension and its original test and package entry points."""
    removed = before.keys() - after.keys()
    if (after.keys() - before.keys() or any(p.startswith(EXT) for p in after)
            or len(removed) != 84 or sum(p.startswith(EXT) for p in removed) != 79
            or any(history.get(p) != before[p] for p in removed)
            or _originals_digest(before, removed) != PLUGIN_ORIGINALS_SHA256):
        raise ValueError("旧插件及配套入口须与原始版本完全一致，禁止夹带、漏项或新增文件")
    edited = {p for p in after if before[p] != after[p]}
    if (len(edited) != 7 or any(not p.endswith(".md") or after[p][0] != "100644" for p in edited)
            or _originals_digest(before, edited) != PLUGIN_DOCS_SHA256):
        raise ValueError("插件拆分只准同步七份引用说明，禁止改动公共包及其他文件")
    return removed


def _check_desktop_batch(history, before, after):
    """The preceding version updated the client README. Verify both original sets."""
    removed = before.keys() - after.keys()
    if (after.keys() - before.keys() or any(p.startswith("employee-agent/") for p in after)
            or len(removed) != 128 or sum(p.startswith("employee-agent/") for p in removed) != 114
            or not removed <= history.keys()
            or _originals_digest(before, removed) != DESKTOP_ORIGINALS_SHA256
            or _originals_digest(history, removed) != DESKTOP_HISTORY_SHA256):
        raise ValueError("旧客户端和配套入口须核实两个版本的全部原件，不得夹带、漏项或新增文件")
    changed = {p for p in after if before[p] != after[p]}
    docs = {p for p in changed if p.endswith(".md")}
    tests = changed - docs
    if (len(docs) != 6 or len(tests) != 5 or any(after[p][0] != before[p][0] for p in changed)
            or _originals_digest(before, docs) != DESKTOP_DOCS_SHA256
            or _originals_digest(before, tests) != DESKTOP_TESTS_SHA256):
        raise ValueError("本批仅准同步六份引用说明和五份混合测试，公共服务和插件必须保持不变")
    return removed


def _check_tool_split(history, before, after):
    removed = before.keys() - after.keys()
    changed = {path for path in before if before[path] != after.get(path)}
    if (after.keys() - before.keys() or any(p.startswith("functions/p4/tools/") for p in after)
            or len(removed) != 376 or len(changed) != 391 or not changed <= history.keys()
            or _originals_digest(history, changed) != TOOL_HISTORY_SHA256
            or _originals_digest(before, changed) != TOOL_BEFORE_SHA256
            or _originals_digest(before, removed) != TOOL_REMOVED_SHA256
            or _originals_digest(after, changed - removed) != TOOL_RESULT_SHA256):
        raise ValueError("复查工具、打包入口、原件或配套调整与本次固定范围不符")
    return changed


def _check_service_split(history, catalog, before, after):
    """The four newer governance records use the original catalog revision."""
    added_later = {CATALOG, "docs/SDK-INVENTORY.md", "docs/SDK-GOVERNANCE-PLAN.md",
                   ".srin/tasks/core-governance/TASK_STATE.md"}
    removed = before.keys() - after.keys()
    changed = {p for p in before if before[p] != after.get(p)}
    if (after.keys() - before.keys() or len(removed) != 206 or len(changed) != 236
            or changed - history.keys() != added_later or not added_later <= catalog.keys()):
        raise ValueError("复查服务拆分范围或历史原件不符")
    originals = {p: (catalog if p in added_later else history)[p] for p in changed}
    if (_originals_digest(originals, changed) != SERVICE_HISTORY_SHA256
            or _originals_digest(before, changed) != SERVICE_BEFORE_SHA256
            or _originals_digest(before, removed) != SERVICE_REMOVED_SHA256
            or _originals_digest(after, changed - removed) != SERVICE_RESULT_SHA256):
        raise ValueError("复查服务原件、专用路由、验收清单或配套调整不一致")
    return {v[1] for v in originals.values()} | {before[p][1] for p in changed}


def _check_daily_split(history, catalog, before, after):
    """Check both the retired inputs and the shared implementations extracted from them."""
    inventory = "docs/SDK-INVENTORY.md"
    removed = before.keys() - after.keys()
    added = after.keys() - before.keys()
    changed = {p for p in before if before[p] != after.get(p)}
    if (len(removed) != 142 or len(changed) != 158 or len(added) != 15
            or changed - history.keys() != {inventory} or inventory not in catalog):
        raise ValueError("日报拆分范围或历史原件不符")
    originals = {p: (catalog if p == inventory else history)[p] for p in changed}
    if (_originals_digest(originals, changed) != DAILY_HISTORY_SHA256
            or _originals_digest(before, changed) != DAILY_BEFORE_SHA256
            or _originals_digest(before, removed) != DAILY_REMOVED_SHA256
            or _originals_digest(after, (changed - removed) | added) != DAILY_RESULT_SHA256):
        raise ValueError("日报原件、公共能力、预览入口或配套调整不一致")
    return {v[1] for v in originals.values()} | {before[p][1] for p in changed}


def _check_summary_fix(before, after):
    changed = {p for p in before.keys() | after.keys() if before.get(p) != after.get(p)}
    if (changed != {"frontend/tools/workstation-preview/workstation-preview.mjs",
                    "frontend/tools/workstation-review-roles.test.mjs"}
            or not changed <= before.keys() & after.keys()
            or _originals_digest(before, changed) != SUMMARY_BEFORE_SHA256
            or _originals_digest(after, changed) != SUMMARY_RESULT_SHA256):
        raise ValueError("统计修正仅限固定版本的预览接口与角色测试")
    return {before[p][1] for p in changed}


def _check_report_retirement(history, before, after):
    """Bind retired endpoints, shared handlers and isolation tests to both revisions."""
    removed = before.keys() - after.keys()
    added = after.keys() - before.keys()
    changed = {p for p in before if before[p] != after.get(p)}
    if (len(removed) != 4 or len(changed) != 33 or not changed <= history.keys()
            or added != {"backend/internal/core/retired_report_test.go"}):
        raise ValueError("后端日报拆分范围或历史原件不符")
    if (_originals_digest(history, changed) != REPORT_HISTORY_SHA256
            or _originals_digest(before, changed) != REPORT_BEFORE_SHA256
            or _originals_digest(before, removed) != REPORT_REMOVED_SHA256
            or _originals_digest(after, (changed - removed) | added) != REPORT_RESULT_SHA256):
        raise ValueError("后端日报路由、授权、回归或历史版本不一致")
    return {tree[p][1] for tree in (history, before) for p in changed}


def _check_readback_fix(before, after):
    changed = {p for p in before.keys() | after.keys() if before.get(p) != after.get(p)}
    if (len(changed) != 8 or not changed <= before.keys() & after.keys()
            or _originals_digest(before, changed) != READBACK_BEFORE_SHA256
            or _originals_digest(after, changed) != READBACK_RESULT_SHA256):
        raise ValueError("回执修正仅限已核对的授权、管理读回、联测夹具及对应测试和说明")
    return {before[p][1] for p in changed}


def _check_assembly_split(history, before, after):
    prefix = "backend/delivery/core-release/"
    docs = {"backend/README.md", "backend/docs/DEVELOPMENT.md"}
    publishers = {prefix + "publish-toolkits.sh", prefix + "publish-portable-toolkits.sh"}
    removed = before.keys() - after.keys()
    changed = {p for p in before.keys() & after.keys() if before[p] != after[p]}
    sources = removed | docs | publishers
    if (after.keys() - before.keys() or changed != docs or len(removed) != 14
            or any(not p.startswith(prefix) for p in removed)
            or {p for p in after if p.startswith(prefix)} != publishers
            or not sources <= history.keys() & before.keys()
            or any(before[p] != history[p] for p in removed | publishers)
            or _originals_digest(history, sources) != ASSEMBLY_HISTORY_SHA256
            or _originals_digest(before, sources) != ASSEMBLY_BEFORE_SHA256
            or _originals_digest(after, docs | publishers) != ASSEMBLY_RESULT_SHA256):
        raise ValueError("只可移出指定的 14 份旧组装材料并更新两份说明，须保留两个发布脚本及历史原件")
    return {tree[p][1] for tree in (history, before) for p in sources}


def _check_template_split(history, before, after):
    removed = before.keys() - after.keys()
    changed = {p for p in before.keys() & after.keys() if before[p] != after[p]}
    sources = removed | changed
    if (after.keys() - before.keys() or len(removed) != 40 or len(changed) != 4
            or not sources <= history.keys()
            or any(before[p] != history[p] for p in removed)
            or _originals_digest(history, sources) != TEMPLATE_HISTORY_SHA256
            or _originals_digest(before, sources) != TEMPLATE_BEFORE_SHA256
            or _originals_digest(after, changed) != TEMPLATE_RESULT_SHA256):
        raise ValueError("只可移出指定的 40 份历史材料并更新三份引用和公共模板联测，须保留历史原件")
    return {tree[p][1] for tree in (history, before) for p in sources}


def _check_preview_split(history, catalog, before, after):
    inventory = "docs/SDK-INVENTORY.md"
    removed = before.keys() - after.keys()
    changed = {p for p in before.keys() & after.keys() if before[p] != after[p]}
    sources = removed | changed
    if (after.keys() - before.keys() or len(removed) != 12 or len(changed) != 14
            or sources - history.keys() != {inventory} or inventory not in catalog):
        raise ValueError("预览拆分范围或历史原件不符")
    originals = {p: (catalog if p == inventory else history)[p] for p in sources}
    if (_originals_digest(originals, sources) != PREVIEW_HISTORY_SHA256
            or _originals_digest(before, sources) != PREVIEW_BEFORE_SHA256
            or _originals_digest(before, removed) != PREVIEW_REMOVED_SHA256
            or _originals_digest(after, changed) != PREVIEW_RESULT_SHA256):
        raise ValueError("预览原件、路由登记、共享服务测试或联验材料不一致")
    return {tree[p][1] for tree in (originals, before) for p in sources}


def _check_preview_adapter(history, before, after):
    changed = {p for p in before if before[p] != after.get(p)}
    if (before.keys() != after.keys() or len(changed) != 3 or not changed <= history.keys()
            or _originals_digest(history, changed) != ADAPTER_HISTORY_SHA256
            or _originals_digest(before, changed) != ADAPTER_BEFORE_SHA256
            or _originals_digest(after, changed) != ADAPTER_RESULT_SHA256):
        raise ValueError("只可调整三份本机预览适配文件，须核对原件和完整变更")
    return {tree[p][1] for tree in (history, before) for p in changed}


def _check_contract_split(history, before, after):
    removed = before.keys() - after.keys()
    changed = {p for p in before.keys() & after.keys() if before[p] != after[p]}
    sources = removed | changed
    if (after.keys() - before.keys() or len(removed) != 3 or len(changed) != 11
            or any(history.get(p) != before[p] for p in sources)
            or _originals_digest(before, sources) != CONTRACT_BEFORE_SHA256
            or _originals_digest(before, removed) != CONTRACT_REMOVED_SHA256
            or _originals_digest(after, changed) != CONTRACT_RESULT_SHA256):
        raise ValueError("公共契约拆分仅允许核准的说明、生成器和测试，须保留原始工具与旧版接口原件")
    return {before[p][1] for p in sources}


def _check_roster_split(history, before, after):
    removed = before.keys() - after.keys()
    changed = {p for p in before.keys() & after.keys() if before[p] != after[p]}
    sources = removed | changed
    if (after.keys() - before.keys() or len(removed) != 4 or len(changed) != 10
            or not sources <= history.keys()
            or _originals_digest(history, sources) != ROSTER_HISTORY_SHA256
            or _originals_digest(before, sources) != ROSTER_BEFORE_SHA256
            or _originals_digest(before, removed) != ROSTER_REMOVED_SHA256
            or _originals_digest(after, changed) != ROSTER_RESULT_SHA256):
        raise ValueError("名单拆分须核对原版、前版和结果，仅允许原定资料、缺资料保护、选测修正和验证说明")
    return {tree[p][1] for tree in (history, before) for p in sources}


def _check_reference_split(history, before, after):
    removed = before.keys() - after.keys()
    changed = {p for p in before.keys() & after.keys() if before[p] != after[p]}
    sources = removed | changed
    if (after.keys() - before.keys() or len(removed) != 2 or len(changed) != 15
            or any(history.get(p) != before[p] for p in removed)
            or _originals_digest(before, sources) != REFERENCE_BEFORE_SHA256
            or _originals_digest(before, removed) != REFERENCE_REMOVED_SHA256
            or _originals_digest(after, changed) != REFERENCE_RESULT_SHA256):
        raise ValueError("设计与来源原件须匹配固定版本，仅允许核准的引用、逐件检查与配套测试")
    return {before[p][1] for p in sources}


def _check_ledger_split(history, before, after):
    removed = before.keys() - after.keys()
    changed = {p for p in before.keys() & after.keys() if before[p] != after[p]}
    sources = removed | changed
    if (after.keys() - before.keys() or len(removed) != 33 or len(changed) != 7
            or any(history.get(p) != before[p] for p in removed)
            or _originals_digest(before, sources) != LEDGER_BEFORE_SHA256
            or _originals_digest(before, removed) != LEDGER_REMOVED_SHA256
            or _originals_digest(after, changed) != LEDGER_RESULT_SHA256):
        raise ValueError("历史交付清单与回执必须匹配原版，须保留来源、构建和逐件核验边界")
    return {before[p][1] for p in sources}


def _check_receipt_reuse(before, after):
    changed = {p for p in before if before[p] != after.get(p)}
    if (before.keys() != after.keys() or len(changed) != 2
            or _originals_digest(before, changed) != REUSE_BEFORE_SHA256
            or _originals_digest(after, changed) != REUSE_RESULT_SHA256):
        raise ValueError("历史回执复用保护只允许核准的两份验证文件")
    return {before[p][1] for p in changed}


def _check_fixed_batch(history, before, after, batch):
    _, _, removals, edits, original, removed_digest, result = batch
    removed = before.keys() - after.keys()
    changed = {p for p in before.keys() & after.keys() if before[p] != after[p]}
    sources = removed | changed
    added = after.keys() - before.keys()
    if batch[1] == FIXTURE_SOURCE:
        def originals(tree, paths):
            return sorted((Path(p).parent.as_posix(), tree[p]) for p in paths)

        if (_originals_digest(after, added) != FIXTURE_RESULT_SHA256
                or originals(before, removed) != originals(after, added)):
            raise ValueError("协议样例只允许在原目录更名，保留原件、文件模式及两端内容")
    elif added:
        raise ValueError("当前清理批次不允许新增文件")
    if (len(removed) != removals or len(changed) != edits
            or any(history.get(p) != before[p] for p in removed)
            or _originals_digest(before, sources) != original
            or _originals_digest(before, removed) != removed_digest
            or _originals_digest(after, changed) != result):
        raise ValueError("清理必须与核准的原件、移出范围和修改结果逐件一致")
    return {before[p][1] for p in sources}


def _check_profile_batch(before, after):
    """Bind each path to its pre-change mode and blob in the approved ten-file batch."""
    changed = {p for p in before.keys() | after.keys() if before.get(p) != after.get(p)}
    if len(changed) != 10 or any(
            not p.startswith("functions/") or p not in before or p not in after
            or before[p][0] != after[p][0] for p in changed):
        raise ValueError("本批只准修改原清单内的十个文件，不得增删、改名或变更文件模式")
    if _originals_digest(before, changed) != PROFILE_ORIGINALS_SHA256:
        raise ValueError("复查入口的原文件清单与固定版本不一致")


# Freeze the first combined change. Later batches may only reduce the remaining
# inventory. The submitted ledger never decides which paths are in scope.
MODULE_BASE = "c12357f26c3d43b2e4ee5d71b54137bbc8dff650"
MODULE_SOURCE = "5f460f94e096e00b84c1feec233f0de7b6f36af6"
# Only the initial split and the fixes identified in its review can change the checker.
MODULE_BOOTSTRAP = (MODULE_SOURCE, "2a5cc9e004b35721dc742d2ead42254dd4749c6d")
MODULE_INVENTORY = "2a61f0e72d306ff1566e307adc77e57a7fd3f60b4df5d583b4870815dca9e31c"
POLICY_BASE = "4678149d9c020b770335a8c8d6c64ad1d561cfc2"
POLICY_PATHS = {
    ".gitleaks.toml", "scripts/public_tree.py", "scripts/test_public_tree.py",
    "backend/docs/openapi.json", "backend/scripts/verify-company-base.sh",
    "backend/internal/core/task_workspace.go",
}
POLICY_RESULTS = "0238a6a0f1c36d831c4e072bef5658d98841b1bec4bcc898373556383929fa0a"
MODULE_LOG = "governance/public-cleanup.json"
MODULE_CHECKS = PROFILE_CHECKS | {MODULE_LOG}
MODULE_UPDATES = {MODULE_LOG, "governance/public-platform-candidate.json"}


def _module_record(start, source, history, before, after, allowed):
    removed = before.keys() - after.keys()
    edited = {p for p in before.keys() & after.keys() if before[p] != after[p]}
    paths = edited | removed
    if (not paths or after.keys() - before.keys() or paths - allowed
            or removed - history.keys() or any(before[p][0] != after[p][0] for p in edited)):
        raise ValueError("模块范围、文件模式或移出原件不符，禁止新增和改名")
    groups = {}
    for path in sorted(paths):
        name = path.split("/", 1)[0] if "/" in path and not path.startswith(".") else "project"
        groups.setdefault(name, set()).add(path)
    modules = {}
    for name, files in groups.items():
        modules[name] = {
            "edited": len(files & edited), "removed": len(files & removed),
            "history": _originals_digest(history, files & history.keys()),
            "before": _originals_digest(before, files),
            "removed_files": _originals_digest(before, files & removed),
            "after": _originals_digest(after, files & edited),
        }
    objects = {tree[p][1] for tree in (history, before, after) for p in paths & tree.keys()}
    return {"start": start, "source": source, "modules": modules}, objects


def _module_bytes(records):
    ledger = {"schema": 1, "base": MODULE_BASE, "batches": records}
    return (json.dumps(ledger, ensure_ascii=False, indent=2) + "\n").encode()


def _module_hits(source):
    from public_tree import PublicScope, inspect_tree, reference_terms

    return set(inspect_tree(ROOT, source, PublicScope(reference_terms(ROOT))))


def _module_scope(initial):
    hits = _module_hits(MODULE_SOURCE)
    if hits - initial.keys() or _originals_digest(initial, hits) != MODULE_INVENTORY:
        raise ValueError("原始待处理清单不一致")
    return {p for p in hits if not SDK.search(p) and p not in MODULE_CHECKS
            and p not in {".gitleaks.toml", "backend/docs/openapi.json"}
            and not p.startswith((".github/", "backend/cmd/openapi/"))}


def _module_permissions(start, result, remaining):
    if start != POLICY_BASE:
        return remaining, MODULE_UPDATES
    # This approval covers these reviewed blobs, never the same paths at other revisions.
    if (not POLICY_PATHS <= result.keys() or
            _originals_digest(result, POLICY_PATHS) != POLICY_RESULTS):
        raise ValueError("受信登记、验证规则、必跑清单和停用接口说明必须与核准原件逐项一致")
    return remaining | POLICY_PATHS, MODULE_CHECKS


def _check_modules(chain, history, initial, current, intervals, objects):
    # Reconstruct each pair from Git independently of the ledger.
    from check_delivery_source import source_git, tree

    # Each pair is one joint source commit followed by its registration commit.
    fixed = len(MODULE_BOOTSTRAP)
    if len(chain) % 2 or tuple(chain[:2 * fixed:2]) != MODULE_BOOTSTRAP:
        raise ValueError("模块清理必须从固定原件开始，按整批提交源码和登记")
    start, before = MODULE_BASE, initial
    records = []
    first_result = tree(MODULE_SOURCE)
    remaining = _module_scope(first_result) if len(chain) > 2 * fixed else set()
    for source, registered in zip(chain[::2], chain[1::2]):
        result = tree(source) if records else first_result
        bootstrap = len(records) < fixed
        if bootstrap:
            allowed, checks = before.keys(), MODULE_CHECKS
        else:
            allowed, checks = _module_permissions(start, result, remaining)
        record, blobs = _module_record(start, source, history, before, result, allowed)
        objects.update(blobs)
        if not bootstrap and registered != chain[-1]:
            # Only intermediate sources can become inputs to another batch.
            remaining.intersection_update(_module_hits(source))
        checkpoint = current if registered == chain[-1] else tree(registered)
        intervals.append((result, checkpoint, checks))
        records.append(record)
        if (checkpoint.get(MODULE_LOG, (None,))[0] != "100644"
                or source_git("cat-file", "blob", checkpoint[MODULE_LOG][1]) != _module_bytes(records)):
            raise ValueError("模块清单与实际变更不符，禁止改写历史、漏件或更换结果")
        start, before = registered, checkpoint
    path = ROOT / MODULE_LOG
    if (path.resolve() != path or not path.is_file() or path.stat().st_nlink != 1
            or path.read_bytes() != _module_bytes(records)):
        raise ValueError("本地模块清单与已提交的原件不符")
    return records[-1]["source"]


def _check_extraction(root, branch, base):
    """Validate a frozen cross-project diff. No mutable allowlist of business paths."""
    if base != REFERENCE or branch != CLEANUP_BRANCH or root != ROOT:
        raise ValueError("仅限固定主线及本次清理分支")
    if _git(root, "branch", "--show-current").strip() != CLEANUP_BRANCH:
        raise ValueError("实际工作分支与本次清理分支不一致")
    from check_delivery_source import check_source_blobs, tree, validate_public_candidate

    # One first-parent walk replaces repeated merge-base calls for each pair.
    lineage = _git(root, "rev-list", "--first-parent", "--parents", "HEAD").splitlines()
    order = {line.split()[0]: i for i, line in enumerate(lineage)}
    if POLICY_BASE not in order or MODULE_BASE not in order or any(len(line.split()) != 2 for line in lineage[:order[MODULE_BASE]]):
        raise ValueError("模块清理历史缺失或含合并提交")

    def precedes(earlier, later):
        return earlier in order and later in order and order[earlier] >= order[later]

    for earlier, later in ((REFERENCE, COVERAGE["commit"]), (COVERAGE["commit"], EXTRACTION),
                           (EXTRACTION, SCOPE_BASE), (SCOPE_BASE, PROFILE_BASE),
                           (PROFILE_BASE, PROFILE_SOURCE), (PROFILE_SOURCE, PLUGIN_BASE),
                           (PLUGIN_BASE, PLUGIN_SOURCE), (PLUGIN_SOURCE, DESKTOP_BASE),
                           (DESKTOP_BASE, DESKTOP_SOURCE), (DESKTOP_SOURCE, TOOL_BASE),
                           (TOOL_BASE, TOOL_SOURCE), (TOOL_SOURCE, SERVICE_BASE),
                           (SERVICE_BASE, SERVICE_SOURCE), (SERVICE_SOURCE, DAILY_BASE),
                           (DAILY_BASE, DAILY_SOURCE), (DAILY_SOURCE, SUMMARY_BASE),
                           (SUMMARY_BASE, SUMMARY_SOURCE), (SUMMARY_SOURCE, REPORT_BASE),
                           (REPORT_BASE, REPORT_SOURCE), (REPORT_SOURCE, READBACK_BASE),
                           (READBACK_BASE, READBACK_SOURCE), (READBACK_SOURCE, ASSEMBLY_BASE),
                           (ASSEMBLY_BASE, ASSEMBLY_SOURCE), (ASSEMBLY_SOURCE, TEMPLATE_BASE),
                           (TEMPLATE_BASE, TEMPLATE_SOURCE), (TEMPLATE_SOURCE, PREVIEW_BASE),
                           (PREVIEW_BASE, PREVIEW_SOURCE), (PREVIEW_SOURCE, ADAPTER_BASE),
                           (ADAPTER_BASE, ADAPTER_SOURCE), (ADAPTER_SOURCE, CONTRACT_BASE),
                           (CONTRACT_BASE, CONTRACT_SOURCE), (CONTRACT_SOURCE, ROSTER_BASE),
                           (ROSTER_BASE, ROSTER_SOURCE), (ROSTER_SOURCE, REFERENCE_BASE),
                           (REFERENCE_BASE, REFERENCE_SOURCE), (REFERENCE_SOURCE, LEDGER_BASE),
                           (LEDGER_BASE, LEDGER_SOURCE), (LEDGER_SOURCE, REUSE_BASE),
                           (REUSE_BASE, REUSE_SOURCE)):
        if not precedes(earlier, later):
            raise ValueError("清理版本与原件历史不一致")
    before, fixed = tree(COVERAGE["commit"]), tree(EXTRACTION)
    objects = {oid for _, oid in before.values()}
    # The SDK was already extracted before this cleanup. Its approved tree is immutable.
    if _git(root, "diff", "--no-renames", "--name-only", COVERAGE["commit"], "HEAD", "--", "sdk"):
        raise ValueError("清理不得更改公共 SDK")
    # Keep the generator fixed. The approved retirement removes one path from its output.
    selected = "backend/cmd/openapi/review_source_protocol_test.go"
    if _git(root, "diff", "--no-renames", "--name-only", ROSTER_BASE, ROSTER_SOURCE,
            "--", "backend/docs/openapi.json", "backend/cmd/openapi").splitlines() != [selected]:
        raise ValueError("仅允许修正基础选测的单个测试名")
    for start, end in ((COVERAGE["commit"], CONTRACT_BASE), (CONTRACT_SOURCE, ROSTER_BASE),
                       (ROSTER_SOURCE, MODULE_BASE), (MODULE_SOURCE, POLICY_BASE)):
        if _git(root, "diff", "--no-renames", "--name-only", start, end,
                "--", "backend/docs/openapi.json", "backend/cmd/openapi"):
            raise ValueError("接口说明或生成器在核准范围外发生变化")
    if _git(root, "diff", "--no-renames", "--name-only", POLICY_BASE, "HEAD", "--", "backend/cmd/openapi"):
        raise ValueError("本次只移出已停用的接口说明，不得改动生成器")
    previous, scoped = tree(SCOPE_BASE), tree(PROFILE_BASE)
    source, archived = tree(PROFILE_SOURCE), tree(PLUGIN_BASE)
    public, desktop = tree(PLUGIN_SOURCE), tree(DESKTOP_BASE)
    candidate, combined = tree(DESKTOP_SOURCE), tree(TOOL_BASE)
    public_tools, services = tree(TOOL_SOURCE), tree(SERVICE_BASE)
    coordinator, daily = tree(SERVICE_SOURCE), tree(DAILY_BASE)
    shared, overview = tree(DAILY_SOURCE), tree(SUMMARY_BASE)
    corrected, reports = tree(SUMMARY_SOURCE), tree(REPORT_BASE)
    retired_reports, initial = tree(REPORT_SOURCE), tree(READBACK_BASE)
    readback, assembly = tree(READBACK_SOURCE), tree(ASSEMBLY_BASE)
    packaged, legacy = tree(ASSEMBLY_SOURCE), tree(TEMPLATE_BASE)
    split, previews = tree(TEMPLATE_SOURCE), tree(PREVIEW_BASE)
    common, proxy = tree(PREVIEW_SOURCE), tree(ADAPTER_BASE)
    adapted, documented = tree(ADAPTER_SOURCE), tree(CONTRACT_BASE)
    published, bundled = tree(CONTRACT_SOURCE), tree(ROSTER_BASE)
    detached, prior_docs = tree(ROSTER_SOURCE), tree(REFERENCE_BASE)
    references, prior_records = tree(REFERENCE_SOURCE), tree(LEDGER_BASE)
    archived_receipts, checked = tree(LEDGER_SOURCE), tree(REUSE_BASE)
    history = tree(REFERENCE)
    cursor = REUSE_SOURCE
    protected = prior_result = tree(cursor)
    intervals = []
    for batch in CLEANUP_BATCHES:
        start, end = batch[:2]
        for earlier, later in ((cursor, start), (start, end)):
            if not precedes(earlier, later):
                raise ValueError("新增清理批次与原件历史不一致")
        prior, result = tree(start), tree(end)
        objects.update(_check_fixed_batch(history, prior, result, batch))
        intervals.append((prior_result, prior, PROFILE_CHECKS))
        cursor, prior_result = end, result
    if not precedes(cursor, MODULE_BASE):
        raise ValueError("当前工作区未包含核准的清理版本")
    current = tree("HEAD")
    module_initial = tree(MODULE_BASE)
    intervals.append((prior_result, module_initial, PROFILE_CHECKS))
    chain = [line.split()[0] for line in reversed(lineage[:order[MODULE_BASE]])]
    cursor = _check_modules(chain, history, module_initial, current, intervals, objects)
    _check_profile_batch(scoped, source)
    objects.update({scoped[p][1] for p in scoped if scoped[p] != source[p]})
    removed = _check_plugin_batch(history, archived, public)
    objects.update({archived[p][1] for p in removed})
    retired = _check_desktop_batch(history, desktop, candidate)
    objects.update({history[p][1] for p in retired} |
                       {v[1] for p, v in desktop.items() if v != candidate.get(p)})
    separated = _check_tool_split(history, combined, public_tools)
    objects.update({source[p][1] for source in (history, combined) for p in separated})
    objects.update(_check_service_split(history, before, services, coordinator))
    objects.update(_check_daily_split(history, before, daily, shared))
    objects.update(_check_summary_fix(overview, corrected))
    objects.update(_check_report_retirement(history, reports, retired_reports))
    objects.update(_check_readback_fix(initial, readback))
    objects.update(_check_assembly_split(history, assembly, packaged))
    objects.update(_check_template_split(history, legacy, split))
    objects.update(_check_preview_split(history, before, previews, common))
    objects.update(_check_preview_adapter(history, proxy, adapted))
    objects.update(_check_contract_split(history, documented, published))
    objects.update(_check_roster_split(history, bundled, detached))
    objects.update(_check_reference_split(history, prior_docs, references))
    objects.update(_check_ledger_split(history, prior_records, archived_receipts))
    objects.update(_check_receipt_reuse(checked, protected))
    for start, end, allowed in ((fixed, previous, CHECK_FILES), (previous, scoped, SCOPE_FILES),
                                (source, archived, PROFILE_CHECKS), (public, desktop, PROFILE_CHECKS),
                                (candidate, combined, PROFILE_CHECKS), (public_tools, services, PROFILE_CHECKS),
                                (coordinator, daily, PROFILE_CHECKS), (shared, overview, PROFILE_CHECKS),
                                (corrected, reports, PROFILE_CHECKS), (retired_reports, initial, PROFILE_CHECKS),
                                (readback, assembly, PROFILE_CHECKS),
                                (packaged, legacy, PROFILE_CHECKS),
                                (split, previews, PROFILE_CHECKS),
                                (common, proxy, PROFILE_CHECKS),
                                (adapted, documented, PROFILE_CHECKS),
                                (published, bundled, PROFILE_CHECKS),
                                (detached, prior_docs, PROFILE_CHECKS),
                                (references, prior_records, PROFILE_CHECKS),
                                (archived_receipts, checked, PROFILE_CHECKS),
                                *intervals):
        changed = {p for p in start.keys() | end.keys() if start.get(p) != end.get(p)}
        if changed - allowed:
            raise ValueError(f"清理后出现范围外改动 {sorted(changed - allowed)[0]}")
    check_source_blobs(objects)
    validate_public_candidate(current)
    if _read(root / "governance/public-platform-candidate.json")["source_commit"] != cursor:
        raise ValueError("清理范围必须与登记的公共版本一致")
    return cursor


def check_delta(root, base):
    """Include both paths of renames, staged content and local/untracked edits."""
    if base is not None:
        if not re.fullmatch("[a-f0-9]{40}", base):
            raise ValueError("范围检查需要可信的完整基准提交")
        requested = base
        base = _git(root, "merge-base", base, "HEAD").strip()
    else:
        requested = base = "HEAD"
    branch = os.environ.get("GITHUB_HEAD_REF") or _git(root, "branch", "--show-current").strip()
    cleanup = requested == REFERENCE and branch == CLEANUP_BRANCH
    if cleanup:
        base = _check_extraction(root, branch, base)
    new = _names(root, "ls-files", "--others", "--exclude-standard")
    diff = ("diff", "--no-renames", "--no-ext-diff", "--no-textconv")
    # Also examine the index: an unstaged reversal must not hide a staged violation.
    for staged in [(), ("--cached",)]:
        if cleanup and _names(root, *diff, *staged, "HEAD", "--name-only"):
            raise ValueError("整批登记后出现未提交的变动，请按同版核对")
        names = _names(root, *diff, *staged, base, "--name-only")
        if not staged:
            names |= new
        check_scope(branch, names, cleanup=cleanup)
        if cleanup and (new or names - MODULE_CHECKS):
            raise ValueError(f"本轮只允许核准的检查文件，另有 {sorted(new | (names - MODULE_CHECKS))[0]}")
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
    check_scope_cases(expected["expected"])
    validate_receipts(_read(index), commit=head, run=expected["run"], assembly=expected["assembly"],
                      authors=expected["authors"], expected=expected["expected"],
                      evidence_dir=index.resolve().parent)
