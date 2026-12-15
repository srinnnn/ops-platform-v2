// Runs only in Chrome's isolated world on an approved shop page. Unselected fields
// remain in this document. Never return session headers or whole API responses.
export async function merchant(channel, shop, task, mode, fields) {
  const mini = channel === 'mini_program';
  const allowed = mini
    ? /^https:\/\/weisas-admin\.baozun\.com\/newframe\/#\/commodity\/(?:commoditylibrary|price)(?:\?|$)/
    : /^https:\/\/store\.weixin\.qq\.com\/shop\/goods\/list(?:[?#]|$)/;
  if (!allowed.test(location.href)) return {state:'login'};
  const assert = value => { if (!value) throw Error('商品资料无法确认'); };
  const scalar = value => {
    if (value == null) return null;
    assert(typeof value === 'string' || Number.isFinite(value));
    return value;
  };
  const headers = {'Content-Type':'application/json'};
  try {
    if (mini) {
      const auth = JSON.parse(atob(localStorage.getItem('QXV0aG9yaXphdGlvbg==') || ''));
      assert(typeof auth === 'string' && /^Bearer [A-Za-z0-9._-]{40,900}$/.test(auth));
      headers.Authorization = auth;
    } else {
      const cookie = document.cookie.split(';').map(x => x.trim()).find(x => x.startsWith('biz_magic='));
      assert(cookie && cookie.length > 10);
      headers.biz_magic = decodeURIComponent(cookie.slice(10));
    }
  } catch { return {state:'login'}; }

  async function read(path, body) {
    const url = mini ? path : '/shop-faas/' + path + '?token=&lang=zh_CN';
    const reply = await fetch(url, {credentials:'same-origin', redirect:'error', headers,
      method:body ? 'POST' : 'GET', body:JSON.stringify(body), signal:AbortSignal.timeout(20000)});
    if (reply.status === 401 || reply.status === 403) throw Error('login');
    assert(reply.ok);
    const result = await reply.json();
    if (!mini) return result;
    assert(result.statusCode === '100010');
    return result.data;
  }
  async function identity() {
    if (mini) {
      const row = await read('/api/admin/v1/store/detail');
      if (String(row.id) !== shop) return null;
      return {id:scalar(row.id), name:scalar(row.name), status:scalar(row.status)};
    }
    const row = await read('mmecnodelogin/session/getShopSwitchList');
    assert(row.code === 0);
    if (row.list.length !== 1 || row.list[0].appid !== shop) return null;
    return [{id:shop, name:scalar(row.list[0].nickname)}];
  }
  let shop_before;
  try { shop_before = await identity(); }
  catch (error) { return {state:error.message === 'login' ? 'login' : 'failed'}; }
  if (!shop_before) return {state:'mismatch'};
  if (mode === 'check') return {state:'ready'};

  const pin = JSON.stringify([task.task_id, task.standard_sha256, channel, shop, task.codes]);
  if (mode === 'select') {
    const cached = globalThis.ritualsCatalogue;
    delete globalThis.ritualsCatalogue;
    assert(cached?.pin === pin && cached.index.captured_at === fields.captured_at &&
      Date.now() / 1000 - fields.captured_at <= 600);
    const {index, hidden} = cached;
    const get = (array, i) => {
      assert(Number.isSafeInteger(i) && i >= 0 && i < array.length);
      return array[i];
    };
    const codes = new Set(task.codes);
    if (mini) {
      for (const [q,p,r] of fields.rows) {
        const query = get(index.queries,q);
        const row = get(get(query.pages,p).rows,r);
        assert(codes.has(query.code) && row.sku_code === query.code);
        Object.assign(row, hidden.get(row));
      }
    } else {
      const detail = (b,r) => {
        const batch = get(index.details,b), row = get(batch.rows,r);
        assert(String(batch.requested_id) === String(row.product_id) && codes.has(row.sku_code.trim()));
        return row;
      };
      for (const [b,r] of fields.details) {
        const row = detail(b,r);
        row.detail_price = hidden.get(row);
      }
      for (const pass of ['before','after']) {
        for (const [p,i,j,b,r] of fields[pass]) {
          const product = get(get(index[pass],p).rows,i), quote = get(product.quotes,j), row = detail(b,r);
          assert(String(product.id) === String(row.product_id) && String(quote.sku_id) === String(row.sku_id)
            && quote.snapshot === row.snapshot);
          product.name = hidden.get(product);
          quote.list_price = hidden.get(quote);
        }
      }
    }
    return index;
  }

  assert(mode === 'index');
  const hidden = new WeakMap();
  const retain = (row, value) => { hidden.set(row,value); return row; };
  const index = {channel, format:'catalogue-source-v1', requested_codes:task.codes, captured_at:Date.now()/1000, shop_before};

  async function miniPages(code) {
    const pages = [];
    for (let page = 1; page <= 300; ++page) {
      const data = code
        ? await read('/api/storeprice/list.json', {page,pageSize:100,skuCode:code})
        : await read('/api/admin/v1/item/list', {page,pageSize:100,listStatus:'2',orderList:[{property:'id',direction:'DESC'}]});
      const {page:actual,totalCount:total,totalPages:count} = data.paginator;
      assert(actual === page && Number.isSafeInteger(count) && count >= 0 && count <= 300 && data.list.length <= 100);
      const rows = data.list.map(item => code
        ? retain({item_id:scalar(item.itemId),item_code:scalar(item.itemCode),name:null,sku_id:scalar(item.skuId),
          sku_code:scalar(item.skuCode),sku_status:scalar(item.skuStatus),store_sale_price:null},
          {name:scalar(item.itemName),store_sale_price:scalar(item.storeSalePrice)})
        : {id:scalar(item.id),code:scalar(item.code),status:scalar(item.status),sku_ids:item.skuIdList.map(scalar)});
      pages.push({page,total:scalar(total),pages:count,rows});
      if (page >= count) return pages;
    }
    throw Error('商品列表未读全');
  }

  async function wechatPages() {
    const pages = [], seen = new Set();
    let nextKey;
    for (let page = 1; page <= 100; ++page) {
      const result = await read('mmchannelstradeproductcore/cgi/goods/scanProductPreview', {
        pageSize:20,productStatus:[-1],productSource:'[1,16,32]',searchSource:1,useNew:true,fromProductManager:1,
        channelType:1,needRestrictedInfo:true,pageNum:page,status:[-1],nextKey});
      assert(result.ret === 0 && result.success === true && Number.isSafeInteger(result.totalNum)
        && result.productList.length <= 20);
      const rows = result.productList.map(p => retain({id:scalar(p.productId),name:null,status:scalar(p.status),
        sku_ids:p.skuIdList.skuIds.map(scalar),quotes:p.skuList.map(s => retain({
          sku_id:scalar(s.skuId),snapshot:scalar(s.skuSnapId),list_price:null},scalar(s.price)))},scalar(p.title)));
      pages.push({page,total:result.totalNum,rows});
      if (page * 20 >= result.totalNum) return pages;
      nextKey = result.nextKey;
      assert(typeof nextKey === 'string' && nextKey && !seen.has(nextKey));
      seen.add(nextKey);
    }
    throw Error('商品列表未读全');
  }

  if (mini) {
    index.before = await miniPages();
    index.queries = [];
    for (const code of task.codes) index.queries.push({code,pages:await miniPages(code)});
    index.after = await miniPages();
  } else {
    index.before = await wechatPages();
    index.details = [];
    for (const page of index.before) {
      for (const {id,quotes} of page.rows) {
        const result = await read('mmecnodeproductlist/cgi/goods/getProductSkusPreview', {
          productId:id,skuSnapKeys:quotes.map(q => ({skuId:q.sku_id,snapId:q.snapshot}))});
        assert(result.code === 0 && result.skus.length <= 5000);
        const rows = result.skus.map(({skuKey:k,productSkuInfo:info,status}) => retain({
          product_id:scalar(k.productKey.productId),sku_id:scalar(k.skuId),snapshot:scalar(k.skuSnapId),
          sku_code:scalar(info.skuCode),status:scalar(status),detail_price:null},scalar(info.salePrice)));
        index.details.push({requested_id:id,rows});
      }
    }
    index.after = await wechatPages();
  }
  index.shop_after = await identity();
  assert(index.shop_after);
  const remaining = 600000 - (Date.now() - index.captured_at * 1000);
  assert(remaining > 0);
  const cached = {pin,index,hidden};
  globalThis.ritualsCatalogue = cached;
  setTimeout(() => {
    if (globalThis.ritualsCatalogue === cached) delete globalThis.ritualsCatalogue;
  },remaining);
  return index;
}
