"""Exercise existing collector views with synthetic server facts."""
from pathlib import Path
import subprocess


ROOT = Path(__file__).resolve().parents[2]


def node(script):
    result = subprocess.run(['node', '--input-type=module', '-e', script], capture_output=True, timeout=20)
    assert result.returncode == 0, result.stderr.decode('utf-8', errors='replace')


DOM = r'''
import assert from 'node:assert/strict';
class Element {
  constructor(tag){this.tag=tag;this.children=[];this.hidden=false;this.value='';this._text='';}
  append(...items){this.children.push(...items);}
  replaceChildren(...items){this.children=items;this._text='';}
  set textContent(value){this._text=String(value);this.children=[];}
  get textContent(){return this._text+this.children.map(child=>child.textContent||'').join('');}
  set innerHTML(value){throw Error('Server content must stay text');}
  setAttribute(){}
  addEventListener(){}
  set id(value){this._id=value;nodes.set(value,this);}
  get id(){return this._id;}
}
const nodes=new Map();
globalThis.document={createElement:tag=>new Element(tag),getElementById:id=>{if(!nodes.has(id))nodes.set(id,new Element(id));return nodes.get(id);}};
const tick=()=>new Promise(resolve=>setTimeout(resolve,0));
'''


def test_coupon_view_displays_server_time_snapshot_without_computing_rules():
    path = ROOT / 'p4/tools/rapido/coupon/collector-view.js'
    node(DOM + f"const {{renderCouponReview}}=await import({str(path.as_uri())!r});" + r'''
const container=new Element('main'),saved=[];
const row={key:'1',data:'original-data',rules:'original-rules',record:{number:'1',fields:{'优惠券名称':'<script>synthetic</script>'},pageSchema:[{label:'优惠券名称',kind:'field'}],publicationStatus:'未发布',warnings:['原采集提示']},checks:[{field:'规则字段',actual:'否',expected:'是',status:'different'}]};
const state={platform:{coupon_state:{records:[row],timeReview:{timezone:'Asia/Shanghai',computedAt:'2026-12-09T08:00:00Z',fixedCount:77,relativeCount:1,pendingCount:2,overlapCount:3,boundaryCount:4,windows:[{name:'合成券',publication:'未发布',stage:'领券后有效',reason:'实际日期取决于领取时间',overlapCount:3,boundaryCount:4}]}}},reviews:{'1':{status:'pending'}},coupon_review_revision:8};
renderCouponReview(container,state,value=>saved.push(value));
for(const text of ['固定有效期 77 张','重叠 3 组','边界相接 4 组','领券后有效','实际日期取决于领取时间','原采集提示','未发布','<script>synthetic</script>','规则字段','不一致'])assert.ok(container.textContent.includes(text),text);
const descendants=node=>[node,...node.children.flatMap(descendants)];
assert.equal(descendants(container).filter(node=>node.tag==='script').length,0);
const select=descendants(container).find(node=>node.tag==='select');select.value='problem';
descendants(container).find(node=>node.tag==='button').onclick();
assert.deepEqual(saved,[{key:'1',status:'problem',note:'',data:'original-data',rules:'original-rules',expected_revision:8}]);
renderCouponReview(container,{platform:{coupon_state:{records:[]}}},()=>{});
assert.ok(!container.textContent.includes('固定有效期'));
''')
