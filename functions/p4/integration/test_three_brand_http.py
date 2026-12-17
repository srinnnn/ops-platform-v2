"""节点②：真实 SQLite Core → Functions HTTP → 同批管理员摘要。全部业务输入为合成材料。"""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import shutil
import subprocess
import time
from urllib.parse import urlsplit

import httpx
import pytest

from p4.integration.three_brand_http import functions_server, run_batch

GO = Path(shutil.which('go') or 'D:/AI_DEV/artifacts/ops-core/toolchains/go1.27.3/go/bin/go.exe')
ROOT = Path(__file__).resolve().parents[3]


@contextmanager
def real_core(tmp_path):
    configured=os.environ.get('P4_THREE_BRAND_CORE_MANIFEST')
    if configured:
        yield json.loads(Path(configured).read_text(encoding='utf-8'))
        return
    if not GO.is_file():
        pytest.fail('LOCAL_GO_RUNTIME_REQUIRED: main agent must provide the existing offline Go toolchain')
    manifest_path=tmp_path/'core-manifest.json'
    log_path=tmp_path/'core-fixture.log'
    env=dict(os.environ,P4_THREE_BRAND_CORE_MANIFEST=str(manifest_path),GOPROXY='off',GOSUMDB='off',GOWORK='off',GOTOOLCHAIN='local')
    manifest=None
    completed=False
    with log_path.open('wb') as log:
        process=subprocess.Popen([str(GO),'test','-tags=baseplatform','./internal/core','-run','^TestThreeBrandHTTPHarness$','-count=1','-timeout=5m'],
            cwd=ROOT/'backend',env=env,stdout=log,stderr=subprocess.STDOUT)
        try:
            deadline=time.monotonic()+90
            while not manifest_path.is_file():
                if process.poll() is not None:
                    raise RuntimeError('REAL_CORE_HTTP_HARNESS_FAILED; inspect only the isolated log: '+str(log_path))
                if time.monotonic()>deadline:
                    raise TimeoutError('REAL_CORE_HTTP_HARNESS_START_TIMEOUT')
                time.sleep(.1)
            manifest=json.loads(manifest_path.read_text(encoding='utf-8'))
            assert manifest.get('scope') in (None,'SYNTHETIC_NODE_2_HTTP_ONLY')
            yield manifest
            completed=True
        finally:
            if manifest is not None:
                parsed=urlsplit(manifest['core_url'])
                assert parsed.scheme=='http' and parsed.hostname=='127.0.0.1'
                with httpx.Client(trust_env=False,timeout=3) as client:
                    response=client.post(manifest['core_url']+'/__fixture/stop',headers={'Authorization':'Bearer '+manifest['stop_token']})
                    response.raise_for_status()
            try:process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.terminate()
                try:process.wait(timeout=5)
                except subprocess.TimeoutExpired:process.kill();process.wait()
            if completed and process.returncode != 0:
                raise RuntimeError('CORE_HTTP_MONITOR_RECONCILIATION_FAILED; inspect isolated log: '+str(log_path))


def test_node2_three_brand_real_core_functions_http(tmp_path):
    with real_core(tmp_path) as manifest:
        with functions_server(manifest) as (origin,transport):
            try:
                result=run_batch(manifest,origin)
            except Exception:
                # Paths/status/codes only, never credentials or business bodies.
                print('Actual Core HTTP rejections:',transport.failures[-8:])
                raise
            assert transport.request_count>30
            assert {row['tool'] for row in result['tasks']}=={'bape','rapido','columbia'}
            assert {row['outcome'] for row in result['tasks']}=={'PASS','FAIL'}
            assert all(row['producer']=='FUNCTIONS' and row['monitor_total']==2 and row['monitor_pages']==2
                       and row['files_verified']==2 for row in result['tasks'])
            result['actual_core_http_requests']=transport.request_count
            (tmp_path/'node2-http-evidence.json').write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding='utf-8')
