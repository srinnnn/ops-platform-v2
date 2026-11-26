"""Independent CRM coupon product capture and style coverage review."""
RULE_VERSION = 'coupon-style-and-usage-rule-20261021-v3'
STYLE_PASS_STATUS = '原表款号已全部找到'
PASS_STATUS = '商品与使用规则核对通过'
RULE_ONLY_PASS_STATUS = '使用规则核对通过（全部商品，商品清单跳过）'
COUPONS = ('满2000减200', '满1000减100')
SCOPE_VALUE = '申请商品券：1000-100/2000-200'
EXPECTED_USAGE = {
    '满2000减200':'满2000减200元券，单笔订单实付满2000元及以上可使用。',
    '满1000减100':'满1000减100元券，单笔订单实付满1000元及以上可使用。',
}

