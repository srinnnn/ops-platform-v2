import base64
import hashlib
import io
import json
import subprocess
import tarfile
import tempfile
import unittest
from unittest.mock import patch
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

from public_tree import MATERIALS, PublicScope, inspect_tree, is_public_target, reference_terms


class TreeTests(unittest.TestCase):
    def setUp(self):
        self.policy = PublicScope({"ExampleShop", "示例门店", "mock-group", "e" * 32})

    def test_inspect_labels_and_identifiers_without_blocking_generic_scope(self):
        self.assertFalse(self.policy.contains("brands/{brand_id}/shop_id"))
        for path in ("ExampleShopOptions", "forExampleShop", "get_exampleShop_item", "MOCK-GROUP",
                     "asset/exampleSHOP.jpg", "scope_" + "e" * 32, r"\u793a\u4f8b门店",
                     "店铺%E7%A4%BA%E4%BE%8B%E9%97%A8%E5%BA%97"):
            with self.subTest(path=path):
                self.assertTrue(self.policy.contains(path))

    def test_main_and_receipts_require_scan_even_without_a_base(self):
        self.assertTrue(is_public_target({"GITHUB_BASE_REF": "main"}, None))
        self.assertTrue(is_public_target({"GITHUB_REF": "refs/heads/main"}, None))
        self.assertTrue(is_public_target({}, Path("manifest")))
        self.assertFalse(is_public_target({"GITHUB_BASE_REF": "other"}, None))

    def test_compound_acronyms_and_shop_codes(self):
        policy = PublicScope({"XYZ", "ECHO", "MS", "AA01"})
        for token in ("newSITXYZConfig", "closeECHOTLS", "TestXYZECHOShop", "IdAa01List"):
            self.assertTrue(policy.contains(token))
        self.assertFalse(policy.contains("TermsAfterImport / TASKITEMS / clients"))

    def test_embedded_pages_in_an_approved_demo(self):
        def document(payload):
            tag = ET.Element("script", type="application/json", id="embedded-pages")
            tag.text = json.dumps({"home": payload.decode("ascii")})
            return ET.tostring(tag, method="html")
        encoded = base64.b64encode(b"<h1>ExampleShop</h1>")
        self.assertIn(("demo.html!home", "content"), self.policy.inspect("demo.html", document(encoded)))
        self.assertIn(("demo.html", "unverified"), self.policy.inspect("demo.html", document(b"?")))

    def test_archive_metadata_is_inspected(self):
        raw = io.BytesIO()
        with zipfile.ZipFile(raw, "w") as z:
            z.comment = b"ExampleShop"
            item = zipfile.ZipInfo("test.js")
            item.comment = b"MOCK-GROUP"
            z.writestr(item, "generic")
        self.assertEqual([hit[1] for hit in self.policy.inspect("x.zip", raw.getvalue())],
                         ["metadata", "metadata"])
        raw = io.BytesIO()
        with tarfile.open(fileobj=raw, mode="w:gz") as z:
            item = tarfile.TarInfo("test.js")
            item.pax_headers = {"comment": "示例门店"}
            z.addfile(item)
        self.assertEqual(self.policy.inspect("x.tgz", raw.getvalue()), [("x.tgz!test.js", "metadata")])

    def test_nested_distribution_artifacts_and_invalid_archive(self):
        nested = io.BytesIO()
        with zipfile.ZipFile(nested, "w") as inner:
            inner.writestr("config.json", '{"name":"示例门店"}')
        raw = io.BytesIO()
        with tarfile.open(fileobj=raw, mode="w:gz") as bundle:
            item = tarfile.TarInfo("package/assets.zip")
            item.size = len(nested.getvalue())
            nested.seek(0)
            bundle.addfile(item, nested)
        self.assertEqual(self.policy.inspect("a.tgz", raw.getvalue()),
                         [("a.tgz!package/assets.zip!config.json", "content")])
        for raw in (b"PK\x03", b"not a zip"):
            self.assertEqual(self.policy.inspect("broken.zip", raw), [("broken.zip", "unverified")])

    def test_binary_and_unreadable_inputs_are_not_silently_passed(self):
        for raw in (b"abc\0", b"\xff", b"version https://git-lfs.github.com/spec/v1\n"):
            self.assertEqual(self.policy.inspect("asset", raw), [("asset", "unverified")])
        with self.assertRaises(ValueError):
            PublicScope(set())

    def test_reviewed_materials_are_required_and_byte_exact(self):
        root = Path(__file__).resolve().parents[1]
        actual = PublicScope(reference_terms(root))
        self.assertEqual(len(MATERIALS), 12)
        for name, (kind, _, expected) in MATERIALS.items():
            with self.subTest(path=name):
                raw = (root / name).read_bytes()
                self.assertEqual(hashlib.sha256(raw).hexdigest(), expected)
                self.assertEqual(actual.inspect(name, raw), [])
                for altered in (b"", raw[:-1], raw + b" ", raw + b"ExampleShop"):
                    self.assertEqual(self.policy.inspect(name, altered), [(name, "unverified")])
                if kind != "metadata":
                    self.assertTrue(actual.inspect("copy/" + name, raw))
        # Public fields remain visible to the text scanner even in a pinned file.
        scope = PublicScope({"Noto Serif SC", "github.com", "BAOZUN RSC"})
        for name, (kind, _, _) in MATERIALS.items():
            if kind in ("metadata", "font", "icon", "go"):
                self.assertEqual(scope.inspect(name, (root / name).read_bytes()), [(name, "content")])

    def test_image_protocol_permission_is_limited_to_the_exact_three_fields(self):
        root = Path(__file__).resolve().parents[1]
        policy = PublicScope(reference_terms(root))
        word = "highcontrast".upper()
        self.assertTrue(policy.contains(word))
        cases = {
            "functions/p2-image/backend/dam_vision_enricher.py": ("vision-tone", (37, 44)),
            "functions/p2-image/backend/dam_query_parser.py": ("query-tone", (79,)),
        }
        for name, (kind, positions) in cases.items():
            with self.subTest(path=name):
                raw = (root / name).read_bytes()
                self.assertEqual(MATERIALS[name][:2], (kind, len(positions)))
                lines = raw.decode().splitlines()
                self.assertEqual(tuple(i for i, line in enumerate(lines, 1) if word in line), positions)
                self.assertEqual(policy.inspect(name, raw), [])
                self.assertEqual(policy.inspect("copy.py", raw), [("copy.py", "content")])
                self.assertEqual(PublicScope({"LOWCONTRAST"}).inspect(name, raw), [(name, "content")])
                # Archive members cannot inherit a top-level material's permission.
                archive = io.BytesIO()
                with zipfile.ZipFile(archive, "w") as target:
                    target.writestr(name, raw)
                self.assertEqual(policy.inspect("x.zip", archive.getvalue()), [("x.zip!" + name, "content")])
                # Force a matching digest in isolation to test independent field validation.
                def repinned(text, count=len(positions), scanner=policy):
                    content = text.encode()
                    row = (kind, count, hashlib.sha256(content).hexdigest())
                    with patch.dict(MATERIALS, {name: row}):
                        return scanner.inspect(name, content)

                text = raw.decode()
                self.assertEqual(repinned(text, 0), [(name, "unverified")])
                self.assertEqual(repinned(text + word), [(name, "unverified")])
                self.assertEqual(repinned(text.replace(word, "OTHER", 1)), [(name, "unverified")])
                self.assertEqual(repinned("\n" + text), [(name, "unverified")])
                fields = ({"TONES =": "OTHER =", "PROMPT =": "NOTES =", "tone：": "scope："}
                          if kind == "vision-tone" else
                          {"ALIASES =": "MAPPING =", '"tone": {': '"scope": {', '"高对比":': '"其他":'})
                for field, fake in fields.items():
                    self.assertIn(field, text)
                    self.assertEqual(repinned(text.replace(field, fake, 1)), [(name, "unverified")])
                moved = text.replace(word, "OTHER", 1) + f"\nother_field = '{word}'\n"
                self.assertEqual(repinned(moved), [(name, "unverified")])
                other = text + "\nother_field = 'ExampleShop'\n"
                self.assertEqual(repinned(other, scanner=self.policy), [(name, "content")])

    def test_entire_commit_and_not_just_clean_working_copy(self):
        with tempfile.TemporaryDirectory() as repo:
            root = Path(repo)
            def git(*args):
                return subprocess.check_output(["git", "-C", repo, *args]).decode().strip()
            git("init", "-q")
            (root / ".hidden").write_text("ExampleShop", encoding="utf8")
            (root / "mock-group.sql").write_text("select 1", encoding="utf8")
            (root / "core.ts").write_text("brand_id", encoding="utf8")
            git("add", ".")
            git("-c", "user.name=test", "-c", "user.email=test@local.invalid", "commit", "-q", "-m", "fixture")
            (root / ".hidden").write_text("generic", encoding="utf8")
            (root / "mock-group.sql").unlink()
            result = inspect_tree(root, git("rev-parse", "HEAD"), self.policy)
            self.assertEqual(set(result), {".hidden", "mock-group.sql"} | MATERIALS.keys())
            for path in MATERIALS:
                self.assertEqual(result[path], [(path, "missing")])
            with self.assertRaises(ValueError):
                inspect_tree(root, "HEAD", self.policy)
