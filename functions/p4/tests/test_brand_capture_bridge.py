import json
from pathlib import Path
import subprocess

import httpx
import pytest

from p4.brand_capture_bridge import BrandCaptureBridge
from p4.platform import digest


ASSIGNMENT = dict(task_id="task", execution_id="execution", application_id="p4-rapido-review",
                  brand_id="brand", payload_ref="task", execution_target="EMPLOYEE_AGENT", lease_id="lease", fencing_token=1)
CONTEXT = dict(task_id="task", execution_id="execution", tool="rapido", brand_id="brand",
               application_id="p4-rapido-review", standard_sha256="a"*64, operation="price", standard_files=[])


def test_bridge_forwards_raw_only_and_binds_functions_receipt():
    checked, requests = [], []
    def transport(request):
        requests.append(request)
        assert request.headers["X-P4-Lease-Id"] == "lease"
        if request.method == "GET":
            return httpx.Response(200, json=CONTEXT)
        raw = json.loads(request.content)
        assert "outcome" not in raw and "result" not in raw
        result = {"outcome": "FAIL", "complete": True}
        return httpx.Response(200, json={**CONTEXT, "capture_sha256": digest(raw), "result": result,
            "review_result": {"producer": "FUNCTIONS", "result_sha256": digest(result),
                              "standard_sha256": CONTEXT["standard_sha256"], "capture_sha256": digest(raw)}})
    with httpx.Client(base_url="https://synthetic.test", transport=httpx.MockTransport(transport)) as remote:
        bridge = BrandCaptureBridge(remote, ASSIGNMENT, "rapido", verify_lease=lambda: checked.append(True))
        result = bridge.capture({**CONTEXT, "collection_complete": True, "files": {}, "outcome": "PASS", "result": {"outcome": "PASS"}})
        assert result["result"]["outcome"] == "FAIL" and len(checked) == 3 and len(requests) == 2
        with pytest.raises(ValueError, match="BINDING"):
            bridge.capture({**CONTEXT, "task_id": "wrong"})


def test_bridge_rejects_wrong_scope_and_unverified_lease():
    with pytest.raises(ValueError, match="SCOPE"):
        BrandCaptureBridge(None, ASSIGNMENT, "columbia", verify_lease=lambda: None)
    def denied():
        raise ValueError("LEASE_EXPIRED")
    with pytest.raises(ValueError, match="LEASE_EXPIRED"):
        BrandCaptureBridge(None, ASSIGNMENT, "rapido", verify_lease=denied).context()


def test_plugin_transport_raw_bytes_and_receipt_validation():
    root = Path(__file__).resolve().parents[1] / "tools"
    script = r'''
      import {readFileSync} from 'node:fs';
      import assert from 'node:assert/strict';
      globalThis.location={href:'https://synthetic.test/?p4_task=task'};
      const context={task_id:'task',execution_id:'execution',tool:'rapido',standard_sha256:'a'.repeat(64),operation:'price'};
      const calls=[];
      globalThis.chrome={runtime:{sendNativeMessage(host,message,reply){
        calls.push(message);assert.equal(host,'com.ops.p4.agent');
        reply({ok:true,result:message.op==='collector_context'?context:{...context,result:{outcome:'FAIL'},review_result:{producer:'FUNCTIONS'}}});
      }}};
      const source=readFileSync(process.argv[1],'utf8');
      const mod=await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'));
      assert.equal(mod.platformTask(),'task');
      const selected=await mod.collectorContext('rapido');
      const file=new File(['raw-byte-only'],'synthetic.xlsx');
      const task=await mod.submitCapture(selected,{collection_complete:true,files:{backend:file},outcome:'PASS'});
      assert.equal(task.result.outcome,'FAIL');
      const packet=calls[1].packet;
      assert.equal(packet.files.backend.base64,Buffer.from('raw-byte-only').toString('base64'));
      assert.equal(packet.outcome,undefined);
      await assert.rejects(()=>mod.collectorContext('columbia'),/归属/);
    '''
    for tool in ("rapido", "columbia"):
        subprocess.run(["node", "--input-type=module", "-e", script, str(root/tool/"brand-capture.js")], check=True, capture_output=True)
