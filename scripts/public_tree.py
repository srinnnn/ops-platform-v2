"""Inspect immutable Git blobs and release archives against an independent reference."""
from __future__ import annotations

import base64
import hashlib
import io
import json
from pathlib import Path
import re
import subprocess
import tarfile
import unicodedata
from urllib.parse import unquote
import zipfile


# Read the owner-confirmed reference from history, never from the proposed tree.
REFERENCE = "7306631645d973796cc2326f08043a47438cc8da"
MAX_FILE = 16 << 20
MAX_EXPANDED = 96 << 20
EMBEDDED = re.compile(r"""<script\b[^>]*\bid\s*=\s*['"]embedded-pages['"][^>]*>(.*?)</script\s*>""",
                      re.IGNORECASE | re.DOTALL)


# Reviewed public materials. Bind the whole file, not a directory or suffix.
# Text is still scanned after parsing the exact non-content fields.
MATERIALS = {
    "backend/go.sum":
        ("go", 88, "7738bad28cbe5f3a705a52040d2388cb29ba6511b147fd51e170c9e7ee034d0f"),
    "frontend/frontend/THIRD_PARTY_NOTICES.md":
        ("license", 1, "c803f263e00e603f898249504bf076e0c5556b36a2b53d6c5cec51e562ea3744"),
    "frontend/frontend/pnpm-lock.yaml":
        ("pnpm", 174, "380a68f7175d47818d545bb3c566a77c2377d3ba4afda395a8d234b8ba621d7c"),
    "frontend/frontend/src/assets/baozun-rsc.png":
        ("icon", 1, "e04c5572ad872f4596a969f9f6c33946dc3a7407466cd6268658fab978999fdb"),
    "frontend/frontend/src/assets/fonts/OFL-NotoSerifSC.txt":
        ("license", 1, "5e0da210fb04058a8c0087985d2d456b931c2579811a49655721d3cf0c36b6d6"),
    "frontend/frontend/src/assets/fonts/rsc-noto-serif-sc-700.woff2":
        ("font", 1, "ab5ba9948f5f785d88fb528874acf4f485985a3d0965bdd2d01f2882c6bb18ae"),
    "frontend/frontend/src/assets/fonts/sources.json":
        ("metadata", 1, "3a769dcc5beeafc44b8fd3d328945b53805978ed5903e05fa6308bd9bee14b79"),
    "frontend/frontend/src/dashboard/dashboard-visuals.css":
        ("color", 35, "ff10402872841eed86dbf339d780e0d579a9d271da2da022dfd8d31b4c44c80a"),
    "frontend/frontend/src/dashboard/dashboard.css":
        ("color", 78, "df42ed883cb94de67da0355b4f6c3647beba53a272113e88c1d3404124a590f6"),
    "frontend/modules/p2-image/library-status.html":
        ("color", 47, "bda4f8bbdfaedb4e7c79eb96def935892d0e25cc78b40043112693f4a9b4e291"),
    "functions/p2-image/backend/dam_vision_enricher.py":
        ("vision-tone", 2, "39e26e29c3ab29db2e0436e4aa67fb7d14efa6e0d1fdccaf8a40dd70f2b8fc2b"),
    "functions/p2-image/backend/dam_query_parser.py":
        ("query-tone", 1, "24fec5fcd53b558456081b3a0461775733e0663b334fa85bec56b32a14f801d4"),
}


def _tone_fields(text, kind, count):
    # Only the reviewed upper-case enum in these three protocol fields.
    word = "highcontrast".upper()
    lines = text.split("\n")
    if kind == "vision-tone":
        anchors = {38: 'PROMPT = """请只根据这张图片可见的内容作判断，不要猜测 SKU、品牌、季节或产品表信息。'}
        slots = {
            37: 'TONES = {"LIGHT", "DARK", "WARM", "COOL", "NEUTRAL", "' + word + '", "LOWCONTRAST"}',
            44: 'tone：只能是 LIGHT（明亮）、DARK（暗调）、WARM（暖调）、COOL（冷调）、NEUTRAL（中性）、'
                + word + '（高对比）、LOWCONTRAST（低对比）之一；不确定时填空字符串。',
        }
    elif kind == "query-tone":
        anchors = {31: "ALIASES = {", 73: '    "tone": {'}
        slots = {79: '        "高对比": "' + word + '", "低对比": "LOWCONTRAST",'}
    else:
        raise ValueError("未知图片协议")
    if (len(slots) != count or text.count(word) != count or
            any(n > len(lines) or lines[n - 1] != expected for n, expected in {**anchors, **slots}.items())):
        raise ValueError("图片色调字段、位置或数量不一致")
    for n in slots:
        lines[n - 1] = lines[n - 1].replace(word, " ", 1)
    return "\n".join(lines)


def _material_text(name, raw):
    kind, count, expected = MATERIALS[name]
    if hashlib.sha256(raw).hexdigest() != expected:
        raise ValueError("公共资料已修改，须重新逐项核实")
    # Exact corporate icon and reviewed font subset. Different bytes, even
    # with the same metadata, must be independently reviewed.
    if kind == "icon":
        if (raw[:16] != b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR" or
                int.from_bytes(raw[16:20], "big") != 1200 or int.from_bytes(raw[20:24], "big") != 1120):
            raise ValueError("图标格式错误")
        return "BAOZUN RSC"
    if kind == "font":
        if raw[:4] != b"wOF2" or int.from_bytes(raw[8:12], "big") != len(raw) or raw[28:48] != bytes(20):
            raise ValueError("字体格式错误")
        return "Noto Serif SC RSC运营一组"
    text = raw.decode("utf-8")
    if kind in {"vision-tone", "query-tone"}:
        return _tone_fields(text, kind, count)
    if kind == "metadata":
        return text
    if kind == "license":
        word = "merchantability".upper()
        if text.count(word) != count:
            raise ValueError("许可声明不完整")
        return text.replace(word, word.lower())
    if kind == "color":
        text, parsed = re.subn(r"#[0-9a-fA-F]{6}\b", " ", text)
    elif kind in {"go", "pnpm"}:
        prefix, size = (r"(?<=h1:)", 32) if kind == "go" else (r"(?<=integrity: sha512-)", 64)
        def check_digest(match):
            if len(base64.b64decode(match[0], validate=True)) != size:
                raise ValueError("依赖摘要长度错误")
            return " "
        text, parsed = re.subn(prefix + r"[a-zA-Z0-9+/]+={0,2}", check_digest, text)
    else:
        raise ValueError("无法核实资料类型")
    if parsed != count:
        raise ValueError("公共资料字段数不一致")
    return text


def _git(root, *args):
    return subprocess.check_output(["git", "--no-replace-objects", "-C", str(root), *args])


def reference_terms(root: Path) -> set[str]:
    def read(name):
        return _git(root, "show", f"{REFERENCE}:{name}").decode("utf-8")

    terms = set()
    for row in json.loads(read("backend/data/brand_master_candidates_v1.json"))["brands"]:
        terms.add(row["display_name"])
        terms.update(row["aliases"])
    ui = "frontend/frontend/src/"
    for row in json.loads(read(ui + "downloads/prototype-brands.json")):
        terms.update((row["code"], row["name"]))
    terms.update(re.findall(r"(?:code|name): '([^']+)'", read(ui + "ui/galaxyArtwork.js")))
    logo = read(ui + "ui/BrandLogo.jsx")
    terms.update(re.findall(r"^  ([A-Z_]+):\[", logo, re.M))
    terms.update(re.findall(r"\['([^']+)','[A-Z_]+'\]", logo))
    terms.update(re.findall(r":'([A-Z]+ [^']+)'", logo))
    terms.update(re.findall(r"(?m)^import (\w+) from '\.\./assets/", logo))
    terms.update(re.findall(r"assets/brands/([a-z-]+)\.", logo))
    terms.update(re.findall(r"已实现([\u4e00-\u9fff]{2,4})（[a-zA-Z]+）", read("functions/README.md")))
    terms.update(re.sub(r"[- &_]+", "", t) for t in tuple(terms) if len(t) > 3)
    terms.update(re.findall(r"[\u4e00-\u9fff]+|[A-Z]{2,}|[A-Za-z]+", " ".join(
        term for term in terms if not term.isascii() or "&" in term)))
    terms.update(re.findall(r"\b[A-Z]&[A-Z]\b", read("backend/docs/API_CONTRACT.md")))
    terms.update(re.findall(r'if seen\["([^"]+)"\]', read("backend/internal/core/brand_candidates_test.go")))
    terms.update(re.findall(r"packaged (\w+) pipeline", read("frontend/tools/workstation-preview/daily-synthetic.py")))
    # Discover the legacy plugin from its package manifest rather than importing its source.
    folder = re.search(r'["\x27]([^"\x27/]+-extension)["\x27]\s*/\s*["\x27]extension',
                       read("frontend/tools/package-review-extension.py"))[1]
    plugin = "frontend/" + folder + "/extension/"
    shop_defs = _git(root, "grep", "-h", "-E", "^const (SHOP|SUBJECT) = ", REFERENCE,
                     "--", plugin + "*.mjs").decode("utf-8")
    terms.update(re.findall(r"(?:code: |name: |SUBJECT = )'([^']+)'", shop_defs))
    terms.update(re.findall(r"\['([\u4e00-\u9fff]+) ", read(plugin + "merchant-access.mjs")))
    terms.update(re.findall(r"\.trim\(\)\s*[!=]==\s*'([\u4e00-\u9fff]+)'", read(plugin + "merchant-context.mjs")))
    scopes = read("backend/internal/core/brand_toolkits.go")
    identifiers = set(re.findall(r"'([a-f0-9]{32})'", read(plugin + "weisas-price.mjs")))
    if len(identifiers) < 7:
        raise ValueError("固定版本的应用标识不完整，请先核对来源")
    terms.update(identifiers)
    terms.update(re.findall(r"(?m)^\s*(\w+)ToolkitBrand\s*=", scopes))
    return {t for t in terms if t and (len(t) > 1 or not t.isascii())}


def _norm(text):
    text = unicodedata.normalize("NFKC", text)
    text = re.sub(r"\\u([0-9a-fA-F]{4})", lambda m: chr(int(m[1], 16)), text)
    return unquote(text)


class PublicScope:
    """Return potential hits, never an automatic approval to release."""

    def __init__(self, terms):
        if not terms or any(not isinstance(t, str) or not t.strip() for t in terms):
            raise ValueError("缺少受信的核对范围")
        self.terms = {_norm(t).casefold() for t in terms}
        self.phrases = re.compile("|".join(re.escape(t) for t in sorted(self.terms)
                                           if not t.isascii() or not t.isalpha() or len(t) >= 5) or r"(?!)")
        self.acronyms = re.compile("|".join(re.escape(t.upper()) for t in sorted(self.terms)
                                            if t.isascii() and t.isalpha() and 3 <= len(t) <= 4) or r"(?!)")
        self.tokens = re.compile(r"[A-Z]+(?=[A-Z][a-z]|\b|[^a-zA-Z])|[A-Z]?[a-z]+|[A-Z]+")

    def contains(self, text):
        value = _norm(text)
        folded = value.casefold()
        if self.phrases.search(folded):
            return True
        # Match file names, route tokens, string constants and mixed-case identifiers.
        value = re.sub(r"\b[0-9a-fA-F]{12,}\b", " ", value)
        if self.acronyms.search(value):
            return True
        for token in re.findall(r"[A-Za-z]+", value):
            if token.casefold() in self.terms:
                return True
            if not token.islower() and not token.isupper():
                if any(piece.casefold() in self.terms for piece in self.tokens.findall(token)):
                    return True
        return False

    def inspect(self, name: str, data: bytes):
        hits = []
        budget = MAX_EXPANDED
        count = 0

        def metadata(path, text):
            if isinstance(text, bytes):
                try:
                    text = text.decode("utf8")
                except UnicodeDecodeError:
                    hits.append((path, "unverified"))
                    return
            if self.contains(text):
                hits.append((path, "metadata"))

        def visit(path, raw, depth):
            nonlocal budget, count
            count += 1
            budget -= len(raw)
            if count > 5000 or budget < 0 or len(raw) > MAX_FILE or depth > 4:
                raise ValueError("超出归档核验上限")
            if self.contains(path):
                hits.append((path, "path"))
            if depth == 0 and path in MATERIALS:
                if self.contains(_material_text(path, raw)):
                    hits.append((path, "content"))
                return
            if raw.startswith(b"PK") or path.lower().endswith((".zip", ".xlsx", ".docx", ".jar")):
                with zipfile.ZipFile(io.BytesIO(raw)) as z:
                    metadata(path, z.comment)
                    for item in z.infolist():
                        if item.file_size > min(budget, MAX_FILE) or item.flag_bits & 1:
                            raise ValueError("无法核验归档条目")
                        metadata(path + "!" + item.filename, item.comment)
                        visit(path + "!" + item.filename, z.read(item), depth + 1)
            elif raw.startswith(b"\x1f\x8b") or path.lower().endswith((".tar", ".tgz", ".tar.gz")):
                with tarfile.open(fileobj=io.BytesIO(raw), mode="r|*") as bundle:
                    for item in bundle:
                        metadata(path + "!" + item.name, "\n".join(
                            [item.uname, item.gname, *item.pax_headers.keys(), *item.pax_headers.values()]))
                        if item.isdir():
                            if self.contains(item.name):
                                hits.append((path + "!" + item.name, "path"))
                            continue
                        if not item.isfile() or item.size > min(budget, MAX_FILE):
                            raise ValueError("不支持的包条目")
                        visit(path + "!" + item.name, bundle.extractfile(item).read(), depth + 1)
            else:
                if raw.startswith(b"version https://git-lfs.github.com/spec/") or b"\x00" in raw:
                    hits.append((path, "unverified"))
                    return
                try:
                    text = raw.decode("utf-8-sig")
                except UnicodeDecodeError:
                    hits.append((path, "unverified"))
                    return
                if self.contains(text):
                    hits.append((path, "content"))
                for payload in EMBEDDED.finditer(text):
                    pages = json.loads(payload[1], object_pairs_hook=list)
                    if not pages or not isinstance(pages, list):
                        raise ValueError("内嵌页面无法核对")
                    for entry in pages:
                        if not isinstance(entry, tuple) or not isinstance(entry[1], str):
                            raise ValueError("内嵌页面格式错误")
                        key, source = entry
                        visit(path + "!" + key, base64.b64decode(source, validate=True), depth + 1)

        try:
            visit(name, data, 0)
        except (ValueError, RuntimeError, OSError, EOFError, tarfile.TarError, zipfile.BadZipFile):
            hits.append((name, "unverified"))
        return hits


def inspect_tree(root: Path, commit: str, policy: PublicScope):
    if not re.fullmatch(r"[0-9a-f]{40}", commit):
        raise ValueError("请固定待核验的提交")
    tree = _git(root, "ls-tree", "-rz", "--full-tree", commit)
    findings = {}
    entries = {}
    for raw in tree.split(b"\0"):
        if not raw:
            continue
        info, path = raw.split(b"\t", 1)
        mode, kind, oid = info.split()
        name = path.decode("utf-8")
        if kind != b"blob" or mode not in (b"100644", b"100755") or (name in MATERIALS and mode != b"100644"):
            findings[name] = [(name, "unverified")]
        else:
            entries[name] = oid
    if not entries:
        raise ValueError("候选树为空")
    with subprocess.Popen(["git", "--no-replace-objects", "-C", str(root), "cat-file", "--batch"],
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE) as git:
        for name, oid in entries.items():
            git.stdin.write(oid + b"\n")
            git.stdin.flush()
            found, kind, size = git.stdout.readline().split()
            if found != oid or kind != b"blob" or int(size) > MAX_FILE:
                git.kill()
                raise ValueError("无法核实对象 " + name)
            data = git.stdout.read(int(size))
            if len(data) != int(size) or git.stdout.read(1) != b"\n":
                raise ValueError("Git 对象不完整")
            hits = policy.inspect(name, data)
            if hits:
                findings[name] = hits
        git.stdin.close()
        if git.wait():
            raise ValueError("未完成 Git 对象核对")
    for name in MATERIALS.keys() - entries.keys():
        findings.setdefault(name, [(name, "missing")])
    return findings


def is_public_target(env, verifying_receipts):
    return bool(verifying_receipts or env.get("GITHUB_BASE_REF") == "main" or
                env.get("GITHUB_REF") == "refs/heads/main")


def require_public_tree(root: Path):
    head = _git(root, "rev-parse", "HEAD").decode().strip()
    findings = inspect_tree(root, head, PublicScope(reference_terms(root)))
    if findings:
        raise ValueError(f"公共主线仍有 {len(findings)} 个文件含专属标识或缺核验，首项 {next(iter(findings))}")
