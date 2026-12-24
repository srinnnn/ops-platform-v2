"""Guard the server image closure and its offline runtime."""
from fnmatch import fnmatchcase
from pathlib import Path, PurePosixPath
import re
import unittest

ROOT = Path(__file__).resolve().parents[2]


class TestCollectorPackaging(unittest.TestCase):
    def test_server_original_js_import_closure_is_copied_in_both_images(self):
        # pilot registers ANF preparation at import time; these two Python
        # dependencies are required in both images as well as the JS engines.
        paths = {'p4/brand_engines.mjs', 'p4/tools/anf/anf/domain.py', 'p4/tools/anf/anf/workbooks.py'}
        queue = list(paths)
        while queue:
            path = queue.pop()
            for target in re.findall(r'''from ['"]([^'"]+)['"]''', (ROOT / path).read_text(encoding='utf-8')):
                if target.startswith('node:'):
                    continue
                resolved = (ROOT / path).parent.joinpath(target.split('?')[0]).resolve().relative_to(ROOT).as_posix()
                if resolved not in paths:
                    paths.add(resolved)
                    queue.append(resolved)
        for name in ('Dockerfile', 'Dockerfile.integration'):
            content = (ROOT / name).read_text(encoding='utf-8')
            context = ROOT / ('.dockerignore' if name == 'Dockerfile' else name + '.dockerignore')
            allowed = [line.strip()[1:] for line in context.read_text(encoding='utf-8').splitlines()
                       if line.strip().startswith('!')]
            for path in paths:
                self.assertIn(path, content, (name, path))
                self.assertTrue(any(fnmatchcase(path, rule) for rule in allowed), (context.name, path))
                for parent in PurePosixPath(path).parents:
                    if str(parent) != '.':
                        self.assertIn(parent.as_posix() + '/', allowed, (context.name, parent))
            self.assertNotIn('p4/tools/anf/**', allowed)
            self.assertNotIn('p4/tools/anf/anf/*.py', allowed)
            self.assertIn('p4/tools/columbia/python_engine/', content)
            self.assertIn('smoke-brand-engines.py', content)

    def test_formal_image_pins_musl_node_and_offline_smoke(self):
        content = (ROOT / 'Dockerfile').read_text(encoding='utf-8')
        self.assertRegex(content, r'FROM node:24-alpine3\.22@sha256:[a-f0-9]{64} AS review-node')
        self.assertIn('libstdc++.so.6*', content)
        self.assertIn('libgcc_s.so.1', content)
        self.assertIn('RUN --network=none PYTHONPATH=/app', content)
        self.assertIn('FROM p4-runtime AS p4-only', content)
        self.assertIn('FROM p4-runtime AS sit-pilots', content)


if __name__ == '__main__':
    unittest.main()
