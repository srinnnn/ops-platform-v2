import type {Snapshot} from './protocol';

/** Live-shop capture is intentionally unavailable until the published-product view is validated. */
export function incompleteWechat(href:string):Snapshot {
  const u=new URL(href);
  return {channel:'wechat_shop',shop_id:'UNVERIFIED',product_id:'UNVERIFIED',stage:'draft',
    page_url:`${u.origin}${u.pathname}`,adapter_version:'post-listing-0.2.0',platform_revision:null,
    complete:false,page_supported:false,declared_sku_count:null,skus:[],
    limitations:['微信小店已上架商品的只读页面与完整SKU/店铺身份尚未完成实测；不能用编辑表单当作已上架价格']};
}

export function captureWechat(_doc:Document,href:string):Snapshot {
  return incompleteWechat(href);
}
