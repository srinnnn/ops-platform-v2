"""RAPIDO 复查身份与文件边界。"""

RAPIDO_BRAND_ID = "842552234f8c9496f6c55ba2359ae221"
APPLICATION_ID = "p4-rapido-review"
P3_APPLICATION_ID = "p3-rapido-promotion"
SCOPE = (RAPIDO_BRAND_ID, APPLICATION_ID)
SHOP_ID = "sit-rapido-review"
STORE_NAME = "微信小程序RD BP"
MERCHANT_SUBJECT = "三星法绅"
EXPECTED_ORIGIN = "https://innoadmin.innourl.cn"
EXPECTED_SHOP = {"internal_scope": SHOP_ID, "code": "GG01", "native_id": "19507", "name": STORE_NAME}
EXECUTION_CONTRACT = "rapido-review-v2"
MAX_WORKBOOK_BYTES = 10 * 1024**2
MAX_STANDARD_BYTES = 2 * 1024**2
XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
