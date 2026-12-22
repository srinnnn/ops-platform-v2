// Synthetic form contract only. No real merchant entry point imports this module.
// A click is not an acknowledgement. Durable ownership and recovery belong to the caller.
export function submitCatalogForm(intent) {
  try {
    const positiveId = id => typeof id === 'string' && /^[1-9]\d{0,29}$/.test(id);
    const positiveCount = n => Number.isSafeInteger(n) && n > 0;
    const {run_id, brand_code, store_name, store_id, operator_id, expected_products,
      expected_skus, expected_parts, baseline_ids, submitted_after, contract_version} = intent;
    if (intent.container_format !== 'ZIP' || intent.exclusive_operator !== true ||
        typeof run_id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(run_id) ||
        !['BAPE','AAPE'].includes(brand_code) || !positiveId(store_id) || !positiveId(operator_id) ||
        (brand_code === 'BAPE') !== (store_id === '22') ||
        typeof store_name !== 'string' || !store_name || store_name !== store_name.trim() ||
        /[\p{Cc}\p{Cf}]/u.test(store_name) ||
        typeof contract_version !== 'string' || !contract_version.trim() ||
        typeof submitted_after !== 'string' || !Number.isFinite(Date.parse(submitted_after)) ||
        !positiveCount(expected_products) || expected_products>200000 ||
        !positiveCount(expected_skus) || expected_skus>2000000 ||
        expected_parts !== Math.ceil(expected_products / 10000) ||
        !Array.isArray(baseline_ids) || !baseline_ids.every(positiveId) ||
        new Set(baseline_ids).size !== baseline_ids.length) return false;

    if (window !== window.top || document.visibilityState !== 'visible' ||
        location.href !== 'https://weisas-admin.baozun.com/newframe/#/commodity/commoditylibrary' ||
        document.title !== store_name + '-智慧商城') return false;
    const visible = node => !node.closest('[hidden],[aria-hidden="true"],[inert]') &&
      node.checkVisibility({checkOpacity:true, checkVisibilityCSS:true});
    const find = selector => [...document.querySelectorAll(selector)].filter(visible);
    const only = selector => {
      const matches = find(selector);
      return matches.length === 1 ? matches[0] : null;
    };
    const compact = node => node.innerText.replace(/\s+/gu, '');
    if (find('input[type=password],input[autocomplete=one-time-code],iframe,.ant-spin-spinning,' +
        '[aria-busy=true],.ant-drawer-mask,.ant-modal-mask,.ant-btn-loading,[role=alertdialog]').length ||
        /请先登录|欢迎登录|扫码登录|安全验证|验证码/.test(document.body.innerText)) return false;
    const header = only('header,[role=banner]');
    const dialog = only('[role=dialog],dialog[open],[aria-modal=true]');
    if (!header || !dialog || dialog.closest('a,form,[role=link]') ||
        dialog.querySelector('a,[role=link],form,[formaction],[form],select,textarea,input:not([type=radio])')) return false;
    for (const [selector, attr, expected] of [
      ['[data-current-shop]', 'data-current-shop', store_name],
      ['[data-current-shop-id],[data-shop-id]', 'data-current-shop-id', store_id],
      ['[data-operator-id]', 'data-operator-id', operator_id]
    ]) {
      const label = only(selector);
      if (!label || !header.contains(label) || label.closest('a,menu,nav,[role=menu],[role=option]') ||
          label.getAttribute(attr) !== expected || label.innerText.trim() !== expected ||
          (label.hasAttribute('data-shop-id') && label.getAttribute('data-shop-id') !== store_id)) return false;
    }
    const tabs = [...dialog.querySelectorAll('[role=tab][aria-selected=true]')];
    if (tabs.length !== 2 || !tabs.every(visible) ||
        compact(tabs[0]) !== '批量导出' || compact(tabs[1]) !== '商品库') return false;
    const selected = dialog.querySelectorAll('input[type=radio]:checked');
    const radio = selected[0];
    if (selected.length !== 1 || !visible(radio) || radio.value !== 'allGoods' || radio.matches(':disabled') || radio.closest('[aria-disabled=true]') ||
        radio.labels.length !== 1 || !dialog.contains(radio.labels[0]) || !visible(radio.labels[0]) ||
        compact(radio.labels[0]) !== '全部商品') return false;
    const buttons = find('button,[role=button],input[type=submit]').filter(node =>
      compact(node) === '提交' || node.value === '提交' || node.getAttribute('aria-label')?.replace(/\s+/gu, '') === '提交');
    const button = buttons[0];
    if (buttons.length !== 1 || !dialog.contains(button) || !button.matches('button[type=button]:enabled') ||
        compact(button) !== '提交' || button.closest('[aria-disabled=true]') ||
        button.hasAttribute('onclick') || button.hasAttribute('href') ||
        (button.hasAttribute('aria-label') && button.getAttribute('aria-label').replace(/\s+/gu, '') !== '提交')) return false;

    // Block a duplicate in the same isolated document even if the handler throws or redraws.
    const attempts = document[Symbol.for('catalog.submit.attempts')] ??= new Set();
    if (attempts.has(run_id)) return false;
    attempts.add(run_id);
    button.click();
    return true;
  } catch {
    return false;
  }
}
