import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';

const registration = JSON.parse(readFileSync(new URL('./activities.json',import.meta.url),'utf8'));
const fields = ['ends_at','kind','name','rule_id','starts_at'];

export function registrationFor(target) {
  if (!target || !fields.every(k=>typeof target[k] === 'string')) return null;
  const scope = Object.fromEntries(fields.map(k=>[k,target[k]]));
  const fingerprint = createHash('sha256').update(JSON.stringify(scope)).digest('hex');
  const coverage = registration[fingerprint];
  if (!['RAPIDO_BEANPOLE','UNCONFIRMED'].includes(coverage)) return null;
  return {scope,coverage};
}
