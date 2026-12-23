"""Validate the project entry, active memory index and public extension popup."""
from __future__ import annotations

import hashlib
import html
from html.parser import HTMLParser
import json
from pathlib import Path
import re
import unicodedata
from urllib.parse import unquote, urlsplit


REQUIRED_TOPICS = {"decisions.md", "pitfalls.md", "shared-plugin.md", "brand-regression.md"}
LINK = re.compile(r"\[([^\]\n]+)\]\(([^)\n]+)\)")
TOPIC = re.compile(r"memory/([a-z0-9][a-z0-9-]*\.md)")
EXTENSION = Path("frontend/anf-extension/extension")
# Exact Git blobs at 7306631645d973796cc2326f08043a47438cc8da. Never refresh on edit.
LEGACY_BAPE = {
    "popup.html": "a5ffc6c2d03cbb59bb88a556169d3b60bf34c01ea01f3939ab00adf5587c9487",
    "popup.js": "503ab7601bff90d98e3c287729577c47e3f80720cf2be0638ad6fb4365eed324",
    "popup.css": "e25693d292959a119283b26f2d4dda463ffb2cb0aa5f1790c78d14d05d0164ca",
    "release.mjs": "06c05f120fb36fe8a412431ae6822957b231171fd3910861b707a5ec479e3a49",
}
BRAND = re.compile(
    r"bape|aape|a bathing ape|rapido|rituals|columbia|bi[oó]r[eé]|nestl[eé]|"
    r"hollister|abercrombie|(?<![a-z])(?:af|a&f|anf|hco)(?![a-z])|碧柔|雀巢|哥比|哥伦比亚",
    re.IGNORECASE,
)


def _file(root: Path, path: Path) -> Path:
    if not path.resolve().is_relative_to(root) or not path.is_file():
        raise ValueError(f"{path}: 缺少文件或链接指向仓库外，请核实相对路径")
    return path


def _entry(root: Path) -> None:
    text = _file(root, root / "AGENTS.md").read_text(encoding="utf-8")
    if len(text.splitlines()) > 50:
        raise ValueError("AGENTS.md 超过 50 行，请将详细流程移到规则索引指向的文档")
    for key in ('<a id="ai-development-workflow"></a>', "RULES-INDEX.md",
                ".srin/MEMORY.md", "scripts/check_governance.py"):
        if key not in text:
            raise ValueError(f"AGENTS.md 缺少必读入口或锚点 {key}")


def _topic(root: Path, path: Path) -> None:
    text = _file(root, path).read_text(encoding="utf-8")
    lines = [line.strip() for line in text.splitlines()]
    states = [line for line in lines if re.match(r"^(?:[-*] )?\**状态\s*[:：]", line)]
    if states != ["状态：有效"]:
        raise ValueError(f"{path}: 索引只收录单独标注「状态：有效」的主题，失效项请保留在归档")
    for line in lines:
        replacement = re.search(r"""\bsuperseded_by\b[*'"`]*\s*[:：=](.*)$""", line, re.IGNORECASE)
        if replacement and replacement[1].strip(" \t*'\"`"):
            raise ValueError(f"{path}: superseded_by 已指向新事实，请将被取代的内容移至归档")
    sections = re.split(r"(?m)^[ \t]*##[ \t]+", text)
    preamble = [line.strip() for line in sections[0].splitlines() if line.strip()]
    if preamble and preamble[0].startswith("# "):
        preamble.pop(0)
    if len(sections) > 1 and all(line == "状态：有效" or re.fullmatch(
            r"""superseded_by\s*[:：=]\s*(""|'')?""", line, re.IGNORECASE) for line in preamble):
        sections = sections[1:]
    for section in sections:
        if not re.search(r"(?m)^(?:- )?来源[：:][ \t]*[^\s*]", section):
            title = section.partition("\n")[0]
            raise ValueError(f"{path}: 「{title}」请补充「来源：」及具体决定或文件")
    for _, link in LINK.findall(text):
        url = urlsplit(link)
        if url.scheme in ("https", "http") and url.netloc:
            continue
        if url.scheme or url.netloc or url.query or Path(unquote(url.path)).is_absolute():
            raise ValueError(f"{path}: 来源请使用仓库相对路径或完整网页链接 {link}")
        target = _file(root, path.parent / unquote(url.path) if url.path else path)
        if url.fragment:
            anchor = f'<a id="{unquote(url.fragment)}"></a>'
            if anchor not in target.read_text(encoding="utf-8"):
                raise ValueError(f"{path}: 引用的锚点失效 {link}")


def _memory(root: Path) -> None:
    index = _file(root, root / ".srin/MEMORY.md")
    raw = index.read_bytes()
    lines = raw.decode("utf-8").splitlines()
    if len(lines) > 200 or len(raw) > 25 * 1024:
        raise ValueError(f"{index}: 请精简索引至 200 行且 25 KB 以内")
    seen = set()
    for number, line in enumerate(lines, 1):
        line = line.strip()
        if not line or (line.startswith("#") and "](" not in line):
            continue
        links = LINK.findall(line)
        match = TOPIC.fullmatch(links[0][1]) if len(links) == 1 else None
        if not match or line.count("](") != 1 or re.search(r"已过期|已取代|被取代|已防护", line):
            raise ValueError(f"{index}:{number} 每行仅保留一条有效主题的相对链接 [标题](memory/主题.md)")
        name = match[1]
        if name in seen:
            raise ValueError(f"{index}:{number} 重复主题 {name}，请合并")
        seen.add(name)
        _topic(root, index.parent / "memory" / name)
    if missing := REQUIRED_TOPICS - seen:
        raise ValueError(f"{index}: 缺少必需主题 {', '.join(sorted(missing))}")


class _PopupAssets(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.scripts: list[str] = []
        self.styles: list[str] = []

    def handle_starttag(self, tag, attrs):
        fields = dict(attrs)
        if tag in {"base", "style"} or (tag in {"link", "script"} and len(fields) != len(attrs)):
            raise ValueError("公共弹窗资源入口变更，请保留原脚本和独立样式表并核对检查范围")
        if tag == "script":
            self.scripts.append(fields.get("src") or "")
        if tag == "link" and "stylesheet" in (fields.get("rel") or "").lower().split():
            self.styles.append(fields.get("href") or "")


def _popup_styles(text: str) -> None:
    # Selectors like #bape-setup do not display text. Keep the empty status dot,
    # but do not allow generated copy, including values obtained via var() or attr().
    css = re.sub(r"/\*.*?\*/", "", text, flags=re.DOTALL)
    css = re.sub(r"\\([0-9a-fA-F]{1,6})\s?", lambda m: chr(int(m[1], 16)), css)
    css = re.sub(r"\\(.)", r"\1", css).lower()
    if re.search(r"@import\b", css):
        raise ValueError("popup.css 不得引入额外样式表，请核对公共弹窗检查范围")
    for value in re.findall(r"(?<![\w-])content\s*:\s*([^;}]+)", css):
        if re.sub(r"!\s*important\s*$", "", value).strip() not in ('""', "''", "none", "normal"):
            raise ValueError("popup.css 禁止使用 content 生成可见文字或图片，请在已检查的公共弹窗中显示")


def _popup(root: Path) -> list[str]:
    folder = root / EXTENSION
    manifest = json.loads(_file(root, folder / "manifest.json").read_text(encoding="utf-8"))
    action = manifest.get("action") if isinstance(manifest, dict) else None
    if not isinstance(action, dict) or action.get("default_popup") != "popup.html":
        raise ValueError("公共弹窗入口变更，请先核对 manifest.json 的 action.default_popup 和检查范围")
    files = {name: _file(root, folder / name).read_bytes() for name in LEGACY_BAPE}
    parser = _PopupAssets()
    parser.feed(files["popup.html"].decode("utf-8"))
    parser.close()
    if sorted(parser.scripts) != ["popup.js", "release.mjs"]:
        raise ValueError("公共弹窗脚本入口变更，请核对 popup.js、release.mjs 和检查范围")
    if parser.styles != ["popup.css"]:
        raise ValueError("公共弹窗样式入口变更，请核对唯一的 popup.css 和检查范围")
    _popup_styles(files["popup.css"].decode("utf-8"))
    if all(hashlib.sha256(raw).hexdigest() == LEGACY_BAPE[name] for name, raw in files.items()):
        return [f"{EXTENSION / name} 公共弹窗仍固定展示 BAPE（73066316 存量，尚未修复）"
                for name in ("popup.html", "popup.js")]
    for name in ("popup.html", *parser.scripts):
        text = unicodedata.normalize("NFKC", html.unescape(files[name].decode("utf-8")))
        text = re.sub(r"\\(?:u([\da-fA-F]{4})|x([\da-fA-F]{2}))",
                      lambda m: chr(int(m[1] or m[2], 16)), text)
        if match := BRAND.search(text):
            raise ValueError(f"{EXTENSION / name} 公共弹窗禁止固定品牌 {match[0]}，请只保留连接、平台和版本更新")
    return []


def check(root: Path) -> list[str]:
    """Raise on regressions and separately report untouched historical defects."""
    try:
        root = root.resolve()
        _entry(root)
        _memory(root)
        return _popup(root)
    except OSError as error:
        raise ValueError(f"治理检查无法读取项目文件，请检查路径及权限 {error}") from error
