// Invoke the checked-in original algorithms without browser or network access.
import {readFileSync} from 'node:fs';
import {priceTables, reviewPrices, reviewTimes} from './tools/rapido/price-review.js';
import {reviewPreparation} from './tools/rapido/task-core.js';
import {generateProducts} from './tools/rapido/product-generator.js';
import {toRuleRecords, validateRules} from './tools/rapido/rules-reader.js';
import {reviewBackend} from './tools/rapido/backend-core.js';
import {inspectRules, recordKey, recordFingerprint, ruleFingerprint, reviewState} from './tools/rapido/coupon/review.js';
import {referenceRules} from './tools/rapido/coupon/reference.js';
import {timeReviewSnapshot} from './tools/rapido/coupon/time-review.js';

const {operation, files, parameters:p, records} = JSON.parse(readFileSync(0, 'utf8'));
let result;
if(operation === 'generate_products'){
  result=generateProducts({sheets:files.original,ruleSheets:validateRules(toRuleRecords(files.rules)),sizeMode:p.size_mode||'new'});
}else if(operation === 'price'){
  const price = files.price ? reviewPrices(priceTables(files.price,'price'),priceTables(files.backend,'backend')) : null;
  const time = files.time ? reviewTimes(priceTables(files.time,'time'),priceTables(files.backend,'backendTime')) : null;
  // Same assembly as price-app.js; the calculators and their precision are unchanged.
  result = price||time;
  if(price&&time){result.results.push(...time.results);result.summary.consistent+=time.summary.consistent;result.summary.issues+=time.summary.issues;}
}else if(operation === 'listing_before'){
  result = reviewPreparation({brand:files.original||[],processed:files.processed,
    ruleSheets:validateRules(toRuleRecords(files.rules)),sizeMode:p.size_mode||'new'});
}else if(operation === 'listing_after'){
  result = reviewBackend({...files,mapping:p.mapping||{'1':'跟随规则'}});
}else if(operation === 'coupon'){
  const rules=referenceRules(p.rules||{}), reviews=p.reviews||{};
  for(const record of records){
    const url=new URL(record.url);
    if(url.origin!=='https://innoadmin.innourl.cn'||url.pathname!=='/inno/bonus.php'||!url.searchParams.get('type_id')||
      !record.fields||typeof record.fields!=='object'||Array.isArray(record.fields)||!Array.isArray(record.pageSchema))throw Error('优惠券详情采集格式或来源不符');
  }
  const ids=records.map(recordKey);
  if(new Set(ids).size!==ids.length)throw Error('优惠券采集 ID 重复');
  if(!Array.isArray(p.coupon_ids)||!p.coupon_ids.length||new Set(p.coupon_ids).size!==p.coupon_ids.length||
    p.coupon_ids.length!==ids.length||p.coupon_ids.some(id=>!ids.includes(id)))throw Error('优惠券采集范围与冻结标准不同');
  result={records:records.map(record=>({key:recordKey(record),record,
    checks:inspectRules(record,rules),data:recordFingerprint(record),rules:ruleFingerprint(record,rules),
    status:reviewState(record,reviews[recordKey(record)],rules)})),timeReview:timeReviewSnapshot(records),rules};
}else throw Error('不支持的 RAPIDO 复核类型');
process.stdout.write(JSON.stringify(result));
