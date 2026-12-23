"""Exercise the project policy against small, isolated files without Git or network."""
import hashlib
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from ops_governance import EXTENSION, LEGACY_BAPE, check
from check_governance import check_approved_rules


ENTRY = '<a id="ai-development-workflow"></a>\nRULES-INDEX.md .srin/MEMORY.md scripts/check_governance.py\n'
INDEX = "# 项目索引\n" + "".join(
    f"- [{name}](memory/{name}.md)\n"
    for name in ("decisions", "pitfalls", "shared-plugin", "brand-regression")
)
STYLE = '<link rel="stylesheet" href="popup.css">'
PAGE = STYLE + '<script src="popup.js" defer></script><script src="release.mjs" type="module"></script>'
CSS = '#bape-setup { padding: 1px } dd::before { content: ""; background: green; }'
TOPIC = "状态：有效\n来源：[已确认的交付规则](../../AGENTS.md#ai-development-workflow)\n"


class GovernanceTest(unittest.TestCase):
    def write(self, relative, value):
        path = self.root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(value.encode("utf-8"))

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.write("AGENTS.md", ENTRY)
        self.write(".srin/MEMORY.md", INDEX)
        for name in ("decisions", "pitfalls", "shared-plugin", "brand-regression"):
            self.write(f".srin/memory/{name}.md", TOPIC)
        self.write(EXTENSION / "manifest.json", '{"action":{"default_popup":"popup.html"}}')
        self.write(EXTENSION / "popup.html", PAGE)
        self.write(EXTENSION / "popup.js", "label.textContent = platform.name")
        self.write(EXTENSION / "popup.css", CSS)
        self.write(EXTENSION / "release.mjs", "const version = '0.2.7'")

    def reject(self, path, values):
        for value in values:
            with self.subTest(value=value), self.assertRaises(ValueError):
                self.write(path, value)
                check(self.root)

    def test_active_topics_and_generic_popup(self):
        self.assertEqual(check(self.root), [])

    def test_same_links_do_not_authorize_rewritten_rules(self):
        project = Path(__file__).resolve().parents[1]
        check_approved_rules(project)
        for path in ("AGENTS.md", "docs/PROJECT_RULES.md"):
            self.write(path, (project / path).read_text(encoding="utf-8"))
        check_approved_rules(self.root)
        for path in ("AGENTS.md", "docs/PROJECT_RULES.md"):
            original = (project / path).read_text(encoding="utf-8")
            self.write(path, original + "\n未核准的例外。\n")
            with self.assertRaisesRegex(ValueError, "核准规则"):
                check_approved_rules(self.root)
            self.write(path, original)

    def test_short_entry_retains_all_required_references(self):
        self.write("AGENTS.md", ENTRY + "\n" * 48)
        self.assertEqual(check(self.root), [])
        self.reject("AGENTS.md", [ENTRY + "\n" * 49] + [
            ENTRY.replace(part, "") for part in ("ai-development-workflow", "RULES-INDEX.md",
                                                 ".srin/MEMORY.md", "scripts/check_governance.py")
        ])

    def test_invalid_index(self):
        self.reject(".srin/MEMORY.md", [
            INDEX.replace("memory/decisions.md", path) for path in (
                "memory/decisions.md#missing", "../decisions.md", "https://example.org/a.md",
                "memory/../decisions.md", "memory/missing.md",
            )
        ] + [
            INDEX + INDEX, INDEX.replace("\n- [pitfalls]", " - [pitfalls]"),
            INDEX.replace("[decisions]", "[已过期]"), INDEX + "临时状态",
            INDEX + "\n" * 200, INDEX + "#" * 25600, INDEX.split("- [brand-regression]")[0],
        ])

    def test_topic_requires_active_status_and_traceable_source(self):
        self.reject(".srin/memory/decisions.md", [
            TOPIC.replace("有效", state) for state in ("过期", "已过期", "被取代", "已取代", "已防护", "")
        ] + [
            TOPIC + "状态：已过期", "状态：有效\n来源：  ", "来源：会议确认",
            TOPIC + "## 新增决定\n本条没有来源\n", TOPIC + "## 已有决定\n来源：\n原文\n",
            TOPIC.replace("AGENTS.md", "missing.md"), TOPIC.replace("#ai-development-workflow", "#gone"),
        ])

    def test_superseded_facts_and_uncited_preamble_are_not_active(self):
        path = ".srin/memory/decisions.md"
        header = "# 业务决定\n状态：有效\n"
        section = "## 决定\n保留业务记录。\n来源：项目会议决定\n"
        for preamble in ("", "superseded_by:\n", "全项目适用。\n来源：负责人确认\n"):
            self.write(path, header + preamble + section)
            self.assertEqual(check(self.root), [])
        self.reject(path, [
            header + "未经核实的额外事实\n" + section,
            header + "superseded_by: ADR-25\n" + section,
            header + section + "- superseded_by：替代决定\n",
            header + section + "**superseded_by**: ADR-25\n",
            TOPIC + "superseded_by = next\n",
        ])

    def test_popup_cannot_redirect_to_an_unchecked_source(self):
        self.reject(EXTENSION / "popup.html", [
            PAGE.replace("popup.js", "other.js"), PAGE + '<script src="other.js"></script>', "",
            PAGE.replace("popup.css", "another.css"), PAGE.replace(STYLE, ""),
            PAGE + '<link rel="alternate STYLESHEET" href="another.css">',
            PAGE + '<style>body { color: navy }</style>', '<base href="/other/">' + PAGE,
        ])
        self.write(EXTENSION / "popup.html", PAGE)
        self.reject(EXTENSION / "manifest.json", [
            "{}", '{"action":{"default_popup":"options.html"}}', "null",
        ])

    def test_styles_do_not_generate_copy_or_import_other_styles(self):
        self.write(EXTENSION / "popup.css", CSS + """
            /* content: 'BAPE' */
            #bape-hint { justify-content: center; }
            .dot::before { content: '' !important; }
            .dot::after { content: none; }
        """)
        self.assertEqual(check(self.root), [])
        self.reject(EXTENSION / "popup.css", [
            '@import "second.css";', '@IMPORT url("second.css");', r'@\69mport "second.css";',
            'p::before { content: "BAPE" }', 'p::after { CONTENT: "接单"; }',
            'p::before { content/**/:var(--label); }', 'p::before { content: attr(title) }',
            r'p::before { \63 ontent: "AAPE"; }', 'p::before { content: "" "BAPE" }',
        ])

    def test_brand_in_any_popup_source(self):
        for name, clean in (("popup.html", PAGE), ("popup.js", ""), ("release.mjs", "")):
            self.reject(EXTENSION / name, [
                clean + brand for brand in ("AF", "HCO", "BAPE", "AAPE", "Rapido", "Rituals",
                                           "Columbia", "碧柔", "雀巢", "Ｎｅｓｔｌé", "B&#65;PE", r"\x42ape")
            ])
            self.write(EXTENSION / name, clean)

    def test_only_byte_exact_group_warns(self):
        original = {"popup.html": PAGE + "<p>BAPE</p>", "popup.js": "show('BAPE')",
                    "popup.css": CSS, "release.mjs": "const version = '0.2.7'"}
        hashes = {key: hashlib.sha256(text.encode()).hexdigest() for key, text in original.items()}
        with patch.dict(LEGACY_BAPE, hashes):
            for key, text in original.items():
                self.write(EXTENSION / key, text)
            warnings = check(self.root)
            self.assertEqual(len(warnings), 2)
            self.assertTrue(all("BAPE" in message and "存量" in message for message in warnings))
            for key, text in original.items():
                self.reject(EXTENSION / key, [text + "\n"])
                self.write(EXTENSION / key, text)
            for key in ("popup.html", "popup.js"):
                self.reject(EXTENSION / key, [original[key].replace("BAPE", "AAPE"),
                                              original[key].replace("BAPE", "")])
                self.write(EXTENSION / key, original[key])
            self.write(EXTENSION / "popup.html", PAGE)
            self.write(EXTENSION / "popup.js", "show(platform.name)")
            self.assertEqual(check(self.root), [])
