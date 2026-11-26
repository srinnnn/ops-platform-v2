import type {Snapshot} from './protocol';
import {captureMiniApi} from './mini_api';
import {captureMiniBatch} from './mini_batch';
import {progressReporter} from './collection_progress';

function safePageUrl():string {const u=new URL(location.href);return `${u.origin}${u.pathname}${u.hash.split('?')[0].split('=')[0]}`;}
function fen(value:string):number|null {const clean=value.replace(/^[¥￥]\s*/,'').trim();if(!/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(clean))return null;
  const [whole,part='']=clean.split('.');const n=Number(whole)*100+Number(part.padEnd(2,'0'));return Number.isSafeInteger(n)?n:null;}
function incomplete():Snapshot {return {channel:'mini_program',shop_id:'UNVERIFIED',product_id:'UNVERIFIED',stage:'draft',
  page_url:safePageUrl(),adapter_version:'readonly-0.2.1',platform_revision:null,complete:false,page_supported:false,
  declared_sku_count:null,skus:[],limitations:['页面读取仅用于线索；商店身份和整件商品的SKU覆盖尚未核实']};}

function captureMini(): Snapshot {
  const result = incomplete();
  if (!location.hash.startsWith('#/commodity/price')) return result;
  const table = document.querySelector('table');
  const headers = [...(table?.querySelectorAll('th') || [])].map(x => x.textContent?.trim() || '');
  const position = (title: string) => headers.indexOf(title);
  for (const name of ['SKU编码','SKU ID','商品编码','商品ID','销售价']) if (position(name)<0) return result;
  const rows = [...(table?.querySelectorAll('tbody tr.ant-table-row') || [])];
  if (!rows.length) { result.limitations.push('列表无可核SKU'); return result; }
  const productIds = new Set<string>();
  result.skus = rows.map(row => {
    const cells = [...row.querySelectorAll('td')].map(x => x.textContent?.trim() || '');
    productIds.add(cells[position('商品ID')]);
    return {sku_id: cells[position('SKU ID')], sku_code: cells[position('SKU编码')],
      specification: cells[position('销售属性')] || '待确认', price_minor: fen(cells[position('销售价')])};
  });
  result.product_id = productIds.size === 1 ? [...productIds][0] : 'UNVERIFIED';
  result.stage = 'live';
  result.limitations.push('这是已保存的销售价；不能代表待保存输入值');
  return result;
}

chrome.runtime.onMessage.addListener((message, _sender, send) => {
  if(message?.type==='RITUALS_CAPTURE_BATCH'){
    void captureMiniBatch(message.codes,progressReporter(message.progressToken)).then(send);return true;
  }
  if (message?.type !== 'RITUALS_CAPTURE_READ_ONLY') return;
  if(Array.isArray(message.expectedCodes)&&message.expectedCodes.length){
    void captureMiniApi(message.expectedCodes,incomplete()).then(send).catch(()=>{
      const result=incomplete();result.limitations.push('只读采集失败');send(result);
    });
    return true;
  }
  try { send(captureMini()); } catch { const result=incomplete();result.limitations.push('页面结构不兼容，读取失败');send(result); }
});
