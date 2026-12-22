// Local synthetic contract only. No live store data or merchant access.
import {createHash} from 'node:crypto';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
export function syntheticContract({brand,shop_id,store_name},operator_id,version='v1',event_type='catalog'){
  const fields={brand_code:brand,store_id:shop_id,store_name,operator_id,event_type,
    identity_encoding:'SHA256_NAMES_V1',operator_name_sha256:sha('test-id'),operator_display_name_sha256:sha('test-display'),
    container_format:'ZIP',binding_window_seconds:30,exclusive_operator:true,
    record_status_rule:'GOODS_COUNTS_V1',record_status_values:{pending:['0','1','2'],complete:['3'],failed:[]},
    all_goods_query:{storeId:shop_id,type:2}};
  const checks={all_goods_scope:true,split_10000_spu:true,sku_total_standard_prices:true,
    scoped_task_identity:true,download_complete:true,record_status_mapping:true,record_order_newest_first:true,
    zip_container_members:true,exclusive_operator_confirmed:true,record_scope_normalization:true};
  const evidence=new TextEncoder().encode(JSON.stringify({kind:'CATALOG_EXPORT_CONTRACT_EVIDENCE',...fields,checks}));
  const contract={...fields,version,evidence_file:'synthetic.json',evidence_sha256:sha(evidence)};
  return {contract,evidence};
}

export const page=(list,more=false)=>({status:200,body:{data:{list}},more});
