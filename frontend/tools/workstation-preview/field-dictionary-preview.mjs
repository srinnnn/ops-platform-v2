import {createHash} from 'node:crypto';

const fixtures = new Map([
  ['f394db42f21dc0b14546113c6bad3224', {app:'p1-biore-daily-report',report:'碧柔合成日报',table:'sample_biore_orders',
    column:'paid_amount',definition:'合成订单的支付金额。',missing:'未收到支付记录。',difference:'本例按支付日期归集。'}],
  ['e4df136a99874a164cf5910e8f8921c9', {app:'p1-anf-hco-daily-report',report:'ANF 合成报数',table:'sample_anf_orders',
    column:'net_amount',definition:'合成订单扣除退款后的金额。',missing:'退款核对尚未完成。',difference:'本例按退款核对日期归集。'}],
]);

const version='sample-v1';
const catalog=Object.fromEntries([...fixtures].map(([brand,spec])=>[brand,[{
  mapping_id:'sample-'+spec.column, field_id:'sample.'+spec.column, scope:'scoped',field_name:'样例金额',
  report:spec.report,category:'合成样例',source_field:'样例金额',definition:spec.definition,type_unit:'元',
  rule:'仅用于本机合成验收',source_location:'合成输入表',status:'draft',physical_table:spec.table,
  physical_column:spec.column,null_meaning:spec.missing,brand_difference:spec.difference,
}]]));
const sha=createHash('sha256').update(JSON.stringify(catalog)).digest('hex');
const error=(status,code)=>({status,body:{error:{code}}});

export function fieldDictionaryPreview({brandId,applicationId,report,catalogVersion,authorized}){
  if(authorized!==true) return error(403,'PERMISSION_DENIED');
  const spec=fixtures.get(brandId);
  if(spec && spec.app!==applicationId) return error(403,'PERMISSION_DENIED');
  if(!spec || (catalogVersion && catalogVersion!==version))return error(404,'FIELD_DICTIONARY_NOT_CONFIGURED');
  const mappings=catalog[brandId].filter(row=>!report || row.report===report);
  return {status:200,body:{schema_version:'1',brand_id:brandId,catalog_sha256:sha,catalog_version:version,mappings:structuredClone(mappings)}};
}
