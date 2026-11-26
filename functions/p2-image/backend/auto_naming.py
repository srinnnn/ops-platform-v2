import base64
import csv
import json
import os
import re
import sys
import time
from openai import OpenAI

DEEPSEEK_KEY = os.environ.get("DEEPSEEK_API_KEY", "").strip()
if not DEEPSEEK_KEY:
    raise SystemExit("未设置 DEEPSEEK_API_KEY")
APPLY = "--apply" in sys.argv
IMG_DIR = next((a for a in sys.argv[1:] if not a.startswith("--")), r"D:\codex\dam\naming_trial\named_images_v2")
REPORT_CSV = os.path.join(IMG_DIR, "_naming_report.csv")

client = OpenAI(api_key=DEEPSEEK_KEY, base_url="https://api.deepseek.com")

PROMPT = """你是电商服装商品图命名助手。分析这张图片，只输出一个 JSON 对象，不要任何解释、不要代码块。
字段：
- color: 服装主色，单个英文单词大写，如 BLACK/WHITE/OFFWHITE/BROWNYELLOW/GREY/BLUE；不确定填 null
- image_type: 图片类型，四选一：MODEL(模特上身图)、PRODUCT(无模特单品图)、DETAIL(局部细节特写)、POSTER(海报图)；不确定填 null
- view: 视角或拍摄部位：FRONT/SIDE/BACK/COLLAR(领口特写)/POCKET(口袋特写)；不确定填 null
严格输出：{"color":"...","image_type":"...","view":"..."}"""

PATTERN = re.compile(r"^COL_PRD_(\d+)_.*_(\d+)$")


def img_b64(path):
    with open(path, "rb") as f:
        return base64.b64encode(f.read()).decode()


def analyze(path):
    resp = client.chat.completions.create(
        model="deepseek-flash",
        messages=[{
            "role": "user",
            "content": [
                {"type": "text", "text": PROMPT},
                {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{img_b64(path)}"}},
            ],
        }],
        response_format={"type": "json_object"},
    )
    text = resp.choices[0].message.content.strip().strip("`")
    return json.loads(text)


def build_new_name(stem, fields):
    m = PATTERN.match(stem)
    parts = [f"COL_PRD_{m.group(1)}" if m else stem]
    for key in ("color", "image_type", "view"):
        v = fields.get(key)
        if v:
            parts.append(str(v).upper())
    if m:
        parts.append(m.group(2))
    return "_".join(parts) + ".png"


files = sorted(f for f in os.listdir(IMG_DIR) if f.lower().endswith((".png", ".jpg", ".jpeg", ".webp")))
rows = []
for i, fname in enumerate(files, 1):
    path = os.path.join(IMG_DIR, fname)
    stem = os.path.splitext(fname)[0]
    fields = {"color": None, "image_type": None, "view": None}
    try:
        for attempt in range(3):
            try:
                fields = analyze(path)
                break
            except Exception:
                if attempt == 2:
                    raise
                time.sleep(2)
        new_name = build_new_name(stem, fields)
        print(f"[{i}/{len(files)}] {fname}")
        print(f"      -> {new_name} | {fields}")
        rows.append([fname, new_name, fields.get("color"), fields.get("image_type"), fields.get("view"), "OK"])
        if APPLY and new_name != fname:
            os.rename(path, os.path.join(IMG_DIR, new_name))
    except Exception as e:
        print(f"[{i}/{len(files)}] {fname} FAILED: {e}")
        rows.append([fname, "", "", "", "", f"FAIL: {e}"])

with open(REPORT_CSV, "w", newline="", encoding="utf-8-sig") as f:
    w = csv.writer(f)
    w.writerow(["original", "new_name", "color", "image_type", "view", "status"])
    w.writerows(rows)
print(f"报告: {REPORT_CSV}  apply={APPLY}")
