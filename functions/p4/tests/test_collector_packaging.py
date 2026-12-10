"""Verify the delivered collector closure, task gate and offline image inputs."""
import importlib.util
from fnmatch import fnmatchcase
import json
from pathlib import Path, PurePosixPath
import re
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / 'delivery/p4/package-brand-collector.py'
spec = importlib.util.spec_from_file_location('collector_packaging', SCRIPT)
packaging = importlib.util.module_from_spec(spec)
spec.loader.exec_module(packaging)


class TestCollectorPackaging(unittest.TestCase):
    @unittest.skipUnless(shutil.which('node'), 'Node unavailable')
    def test_coupon_page_finishes_only_after_worker_confirms_all_reviews(self):
        source=(ROOT/'delivery/p4/collector-extension/collector-page.js').read_text(encoding='utf-8')
        html=(ROOT/'delivery/p4/collector-extension/collector.html').read_text(encoding='utf-8')
        self.assertNotIn('finishCollector',source)
        self.assertNotIn('id="finish"',html)
        source=re.sub(r'^import .*?;\s*','',source,flags=re.M)
        harness="const nodes=new Map();globalThis.document={getElementById:id=>{if(!nodes.has(id))nodes.set(id,{hidden:false});return nodes.get(id)}};globalThis.location={href:'chrome-extension://"+'a'*32+"/collector.html'};const renderCouponReview=()=>{};\n"
        harness+=source+"\nawait new Promise(r=>setTimeout(r,0));nodes.get('controls').hidden=false;renderCoupon({phase:'等待人工',mode:'done',finished:false});if(nodes.get('controls').hidden||nodes.get('status').textContent.includes('任务已结束'))throw Error('Pending review was finished');renderCoupon({phase:'已保存',mode:'done',finished:true});if(!nodes.get('controls').hidden||!nodes.get('status').textContent.includes('任务已结束'))throw Error('Verified finish missing');"
        subprocess.run(['node','--input-type=module','-e',harness],check=True,capture_output=True)
    def files(self, tool):
        return packaging.collect(tool, lambda p: (ROOT / p).read_bytes())

    def test_computation_not_in_employee_artifact(self):
        for tool in packaging.FILES:
            files, eid = self.files(tool)
            self.assertRegex(eid, '^[a-p]{32}$')
            self.assertNotIn('app.js', files)
            self.assertNotIn('engine-worker.js', files)
            self.assertNotIn('price-review.js', files)
            for path in files:
                self.assertNotRegex(path, 'python_engine|native/|review\\.js|engine-client|engine-worker|DiskTask')
            self.assertEqual(json.loads(files['manifest.json'])['background']['service_worker'], 'background.js')

    def test_every_module_dependency_is_packaged_and_has_no_network_endpoint(self):
        for tool in packaging.FILES:
            files, _ = self.files(tool)
            for path, data in files.items():
                if not path.endswith('.js'):
                    continue
                source = data.decode()
                imports = re.findall(r'''(?m)^\s*(?:import|export)\s+(?:[^\n;]*?\sfrom\s*)?['"]([^'"]+)['"]''', source)
                imports += re.findall(r'''\bimport\s*\(\s*['"]([^'"]+)['"]''', source)
                for target in imports:
                    self.assertTrue(target.startswith('.'), (path, target))
                    parts = []
                    for item in (PurePosixPath(path).parent / target.split('?')[0]).parts:
                        if item == '..':
                            self.assertTrue(parts)
                            parts.pop()
                        elif item != '.':
                            parts.append(item)
                    self.assertIn('/'.join(parts), set(files), (path, target))
                self.assertNotRegex(source, r'\b(?:fetch|XMLHttpRequest|WebSocket)\s*\(')

    @unittest.skipUnless(shutil.which('node'), 'Node unavailable')
    def test_absent_task_does_not_start_native_or_legacy_logic(self):
        source = (ROOT / 'delivery/p4/collector-extension/collector-page.js').read_text(encoding='utf-8')
        source = re.sub(r'^import .*?;\s*', '', source, flags=re.M)
        for suffix in ('', '?p4_task=', '?p4_task=../invalid'):
            harness = "const nodes=new Map(); globalThis.document={getElementById:id=>{if(!nodes.has(id))nodes.set(id,{});return nodes.get(id)}};globalThis.location={href:" + json.dumps('chrome-extension://' + 'a'*32 + '/collector.html' + suffix) + "};\n"
            harness += source + "\nawait new Promise(r=>setTimeout(r,0));if(nodes.get('controls').hidden!==true||!nodes.get('status').textContent.includes('请从中台'))throw Error('Task gate failed');"
            subprocess.run(['node', '--input-type=module', '-e', harness], check=True, capture_output=True)

    @unittest.skipUnless(shutil.which('node'), 'Node unavailable')
    def test_all_delivered_scripts_parse(self):
        for tool in packaging.FILES:
            files, _ = self.files(tool)
            for path, data in files.items():
                if path.endswith('.js'):
                    result = subprocess.run(['node', '--input-type=module', '--check'], input=data, capture_output=True)
                    self.assertEqual(result.returncode, 0, (path, result.stderr.decode()))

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
