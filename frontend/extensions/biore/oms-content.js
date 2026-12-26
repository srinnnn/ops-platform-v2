(() => {
  const {install, request, requireValue: check} = biorePage;
  const identity = {
    origin: 'https://oms4.baozun.com', shop: '碧柔天猫官方旗舰店（新）', shopCode: 'BIORE0S04'
  };

  function validId({id, spDocNo}) {
    return typeof id === 'string' && /^[a-f0-9]{24}$/.test(id) &&
      typeof spDocNo === 'string' && /^PM\d{8,30}$/.test(spDocNo);
  }

  // Never copy an object or nested DTO from the backend into a receipt.
  function fields(row, keys) {
    check(row && typeof row === 'object' && !Array.isArray(row));
    return Object.fromEntries(keys.map(key => {
      const value = row[key] ?? null;
      check(value === null || ['string', 'boolean', 'number'].includes(typeof value));
      return [key, value];
    }));
  }

  function list(rows, project) {
    if (rows == null) return [];
    check(Array.isArray(rows));
    return rows.map(project);
  }

  function activity(row) {
    check(row && validId(row) && Array.isArray(row.spInfoTimeSlotList));
    check(row.shopCode === identity.shopCode && row.shopName === identity.shop, 'WRONG_SHOP');
    return {
      ...fields(row, ['id', 'spDocNo', 'shopCode', 'shopName', 'spName', 'status', 'lastModifyTime',
        'ruleType', 'orderType', 'spApply', 'buyerMemo', 'sellerMemo', 'designationGuidesType',
        'attendPromotionMemberSwitch', 'repeatAttendCheck', 'maxApplyNum', 'firstOrderNotAttend',
        'groupNo', 'groupName']),
      spInfoTimeSlotList: row.spInfoTimeSlotList.map(slot => {
        check(typeof slot?.tsStartTime === 'string' && typeof slot.tsEndTime === 'string' &&
          Date.parse(slot.tsStartTime) <= Date.parse(slot.tsEndTime));
        return fields(slot, ['paymentStatus', 'tsStartTime', 'tsEndTime', 'isPresell', 'timeType']);
      })
    };
  }

  function rule(row) {
    return {
      ...fields(row, ['id', 'rulePriority', 'ruleDescription', 'rulePrice', 'ruleItemRows',
        'ruleTotalItemQty', 'priceDoubled', 'totalQtyDoubled', 'skuQtyDoubled', 'maxExecuteTimes']),
      spRuleDetailList: list(row.spRuleDetailList, detail => ({
        ...fields(detail, ['rdSkuType', 'rdSkuContent', 'productTagCode', 'productTagName',
          'comboApplyMode', 'excludeComboTypeFlag', 'excludeComboType', 'rdTotalItemQty', 'rdSkuRows']),
        skuList: list(detail.skuList, sku => fields(sku, ['pfSkuId', 'extCode', 'extName', 'extSkuType'])),
        has_exclusions: Boolean(detail.excludeComboList?.length),
        has_assembled: Boolean(detail.assembleSku?.length)
      })),
      spGiftList: list(row.spGiftList, gift => ({
        ...fields(gift, ['id', 'once', 'giftApply']),
        spGiftSkuList: list(gift.spGiftSkuList, sku => fields(sku, [
          'skuCode', 'skuName', 'barCode', 'qty', 'gsPriority', 'gsTotalCount', 'invStatus'
        ]))
      }))
    };
  }

  async function query(path, body) {
    check(['searchSpInfoList', 'searchSingleSpInfo'].includes(path), 'INVALID_QUERY');
    const result = await request('https://api-oms4.baozun.com/oms4/sp/' + path, body);
    check(result.isSuccess === true, 'READ_FAILED');
    check(result.data && typeof result.data === 'object' && !Array.isArray(result.data));
    if (result.data.shopCode != null) check(result.data.shopCode === identity.shopCode, 'WRONG_SHOP');
    if (result.data.shopName != null) check(result.data.shopName === identity.shop, 'WRONG_SHOP');
    return result.data;
  }

  install(identity, async msg => {
    if (msg.action === 'oms.searchSpInfoList') {
      const {page} = msg;
      check(Number.isSafeInteger(page) && page >= 0 && page < 100, 'INVALID_QUERY');
      const offset = page * 20;
      const data = await query('searchSpInfoList', {
        params: {spInfoOrderExtList: [{specialType: null}], _submitted: true, _submitting: false},
        page: {size: 20, start: offset, skip: offset}, httpOptions: {responseType: 'json'},
        _cache: false, _loading: false, _noEmitOnError: false, sorts: [{field: 'createTime', type: 'desc'}]
      });
      const {count, items} = data;
      check(Number.isSafeInteger(count) && count >= 0 && count <= 2000 && (page === 0 || offset < count) &&
        data.size === 20 && data.start === offset && Array.isArray(items) &&
        items.length === Math.min(20, count - offset));
      const activities = items.map(activity);
      check(new Set(activities.map(item => item.id)).size === items.length);
      return {page, total: count, activities};
    }
    check(msg.action === 'oms.searchSingleSpInfo' && validId(msg), 'INVALID_QUERY');
    check(msg.shopCode === identity.shopCode, 'WRONG_SHOP');
    const {spDocNo, shopCode, id} = msg;
    const data = await query('searchSingleSpInfo', {spDocNo, shopCode, id});
    check(data.id === id && data.spDocNo === spDocNo && Array.isArray(data.spRuleList));
    return {...activity(data), spRuleList: data.spRuleList.map(rule)};
  });
})();
