import os
import pandas as pd
import requests
from concurrent.futures import ThreadPoolExecutor

EXCEL_PATH = r"D:\dam\商品表.xlsx"
OUT_DIR = r"D:\dam\主图下载"
COL_URL = "商品主图"
COL_NAME = "货号"
MAX_WORKERS = 8

df = pd.read_excel(EXCEL_PATH)
os.makedirs(OUT_DIR, exist_ok=True)

headers = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"}


def download(row):
    url = str(row[COL_URL]).strip()
    name = str(row[COL_NAME]).strip() + ".jpg"
    path = os.path.join(OUT_DIR, name)
    if os.path.exists(path):
        return (name, "SKIP")
    try:
        r = requests.get(url, headers=headers, timeout=15)
        if r.status_code == 200 and len(r.content) > 1000:
            with open(path, "wb") as f:
                f.write(r.content)
            return (name, "OK")
        return (name, f"HTTP{r.status_code}")
    except Exception as e:
        return (name, str(e))


rows = [row for _, row in df.iterrows() if str(row[COL_URL]).strip().startswith("http")]
with ThreadPoolExecutor(max_workers=MAX_WORKERS) as pool:
    results = list(pool.map(download, rows))

ok = sum(1 for _, s in results if s == "OK")
skip = sum(1 for _, s in results if s == "SKIP")
fail = len(results) - ok - skip
for name, s in results:
    if s != "OK" and s != "SKIP":
        print("失败", name, s)
print(f"完成：成功 {ok}，跳过 {skip}，失败 {fail}，共 {len(results)} 张")
