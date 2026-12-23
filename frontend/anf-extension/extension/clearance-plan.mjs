// Pure checks for the P3 plugin runner. This module has no browser,
// network, authorization or Pioneer write access.
const codePattern = /^KIC_[0-9]+-[0-9]+-[0-9]+-[0-9]+$/;
const hashPattern = /^[a-f0-9]{64}$/;
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const isId = value => typeof value==='string' && idPattern.test(value);
const isHash = value => typeof value==='string' && hashPattern.test(value);

function invalid(code) { throw new Error(code); }

// Match the P3/M48 digest: sort the exact codes, join with LF, UTF-8, SHA-256.
async function digestCodes(codes) {
  const bytes = new TextEncoder().encode([...codes].sort().join('\n'));
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), x => x.toString(16).padStart(2, '0')).join('');
}

export async function verifyFrozenMembers(plan) {
  const batches = plan?.batches;
  if (!Array.isArray(batches) || !batches.length ||
      batches.some(batch => !Array.isArray(batch) || !batch.length || batch.length > 2000)) {
    invalid('CLEARANCE_BATCHES_INVALID');
  }
  const members = batches.flat();
  if (members.length > 15000 || !Number.isSafeInteger(plan.member_count) ||
      plan.member_count !== members.length || typeof plan.members_sha256 !== 'string' || !hashPattern.test(plan.members_sha256) ||
      members.some(code => typeof code !== 'string' || code.length > 64 || !codePattern.test(code)) ||
      new Set(members).size !== members.length || await digestCodes(members) !== plan.members_sha256) {
    invalid('CLEARANCE_MEMBERS_INVALID');
  }
  return batches.map(batch => [...batch]);
}

// Validate the same business fields consumed by the M48 executor, before
// exposing a server-returned plan to any future browser runner.
export async function verifyFrozenPlan(plan) {
  const brands = {
    e4df136a99874a164cf5910e8f8921c9: ['ANF', 'unex2', 'ANF0S01'],
    ac21743329a6a4f80f7be4438c19c5ef: ['HCO', 'hco', 'HCO0S01']
  };
  const brand=brands[plan?.brand_id], scope=plan?.execution_scope;
  const day=typeof plan?.category_date==='string' && /^\d{4}-\d{2}-\d{2}$/.test(plan.category_date)
    ? new Date(plan.category_date+'T00:00:00Z') : new Date(NaN);
  if (!brand || plan.state!=='FROZEN' || !['new','merge','rebuild'].includes(plan.mode) ||
      !['男','女'].includes(plan.gender) || plan.channel!==brand[1] || plan.rule_version!=='afhco-m48-clearance-v1' ||
      !isId(plan.task_id) || !isId(plan.employee_id) || !isHash(plan.preview_sha256) ||
      !scope || Object.keys(scope).sort().join(',')!=='resource_generation,resource_id,shop_id' ||
      !isId(scope.resource_id) || scope.shop_id!==brand[2] ||
      !Number.isSafeInteger(scope.resource_generation) || scope.resource_generation<1 ||
      !Number.isFinite(day.getTime()) || day.getUTCFullYear()<1 || day.toISOString().slice(0,10)!==plan.category_date) invalid('CLEARANCE_SCOPE_INVALID');
  const prefix=plan.category_date.slice(5).replace('-','');
  const suffix=plan.mode==='new' ? `新增 ${brand[0]} ${plan.gender}装` : `全部整合 ${plan.gender}`;
  if (plan.target_category!==`${prefix} ${suffix}`) invalid('CLEARANCE_TARGET_INVALID');
  await verifyFrozenMembers(plan);
  if (plan.mode==='merge') {
    if (!Array.isArray(plan.source_categories) || !plan.source_categories.length) invalid('CLEARANCE_SOURCES_INVALID');
    const observed=plan.source_categories.map(x=>({id:x?.id,name:x?.name,count:x?.member_count,members_sha256:x?.members_sha256}));
    verifyMergeSources(plan,{channel:plan.channel,gender:plan.gender,sources:observed});
  } else {
    const original=plan.input_file;
    if (!original || Object.keys(original).sort().join(',')!=='file_id,sha256' ||
        !isId(original.file_id) || !isHash(original.sha256)) invalid('CLEARANCE_ORIGINAL_INVALID');
  }
  return structuredClone(plan);
}

export async function verifyTargetMembers(plan, observed) {
  const batches = await verifyFrozenMembers(plan);
  const expected = batches.flat().sort();
  const actual = observed?.codes;
  if (!Array.isArray(actual) || observed.count !== expected.length || actual.length !== expected.length ||
      actual.some(code => typeof code !== 'string' || !codePattern.test(code)) ||
      new Set(actual).size !== actual.length ||
      [...actual].sort().some((code, i) => code !== expected[i])) {
    invalid('CLEARANCE_MEMBERS_MISMATCH');
  }
}

export function verifyMergeSources(plan, observed) {
  const expected = plan?.source_categories;
  if (plan?.mode !== 'merge' || !Array.isArray(expected) || !expected.length ||
      observed?.channel !== plan.channel || observed?.gender !== plan.gender || !Array.isArray(observed.sources)) {
    invalid('CLEARANCE_SOURCES_CHANGED');
  }
  const normalize = (items, countKey) => {
    const ids = new Set();
    return items.map(item => {
      const count = item?.[countKey];
      if (!item || typeof item !== 'object' || Array.isArray(item) ||
          Object.keys(item).sort().join(',') !== ['id', 'name', countKey, 'members_sha256'].sort().join(',') ||
          typeof item.id !== 'string' || !idPattern.test(item.id) || ids.has(item.id) ||
          typeof item.name !== 'string' || !item.name || !Number.isSafeInteger(count) || count < 0 ||
          typeof item.members_sha256 !== 'string' || !hashPattern.test(item.members_sha256)) {
        invalid('CLEARANCE_SOURCES_CHANGED');
      }
      ids.add(item.id);
      return JSON.stringify([item.id, item.name, count, item.members_sha256]);
    }).sort();
  };
  const left = normalize(expected, 'member_count');
  const right = normalize(observed.sources, 'count');
  if (left.length !== right.length || left.some((item, i) => item !== right[i])) invalid('CLEARANCE_SOURCES_CHANGED');
}
