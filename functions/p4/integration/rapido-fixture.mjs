import {pathToFileURL} from 'node:url';
const {priceTables,reviewPrices}=await import(pathToFileURL(process.argv[2]));
const mismatch=process.argv[3]==='true', incomplete=process.argv[4]==='true';
const a=priceTables([{name:'standard',rows:[['SPU','吊牌价','页面价'],['SYNTHETIC',100,80]]}],'price');
const b=priceTables([{name:'backend',rows:[['款号','SKU','吊牌价','售价'],['SYNTHETIC','sku',100,incomplete?'':mismatch?79:80]]}],'backend');
const details=reviewPrices(a,b);
console.log(JSON.stringify({outcome:incomplete?'UNKNOWN':details.summary.issues?'FAIL':'PASS',complete:!incomplete,details}));
