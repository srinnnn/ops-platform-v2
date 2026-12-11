import {existsSync, readFileSync} from 'node:fs';
import {resolve} from 'node:path';

// Each delivery repo can test independently. In the monorepo verify exact P4
// producer provenance as well, so mirrored contract fixtures cannot drift.
export function reviewCollectionFixture(name: 'af_hco_collection_v1.json' | 'af_hco_collection_details_v1.json') {
  const local = readFileSync(resolve('src/test/fixtures',name));
  const producer = resolve('../../functions/p4/tests/fixtures',name);
  if (existsSync(producer) && !local.equals(readFileSync(producer))) throw new Error('P4 producer/Portal fixture drift: ' + name);
  return JSON.parse(local.toString('utf8'));
}
