"""Batch match source images to product rows without inventing product identity."""

from __future__ import annotations

from pathlib import Path
from typing import Callable
import re

import numpy as np
from PIL import Image


# Only known, unambiguous catalogue colors contribute pixel evidence. Other
# colors remain available to the text model without an invented RGB value.
COLOR_REFERENCES = {
    "黑色": (40, 40, 42), "black": (40, 40, 42),
    "米白色": (216, 207, 189), "offwhite": (216, 207, 189),
    "白色": (235, 235, 231), "white": (235, 235, 231),
    "棕黄色": (183, 122, 60), "brownyellow": (183, 122, 60),
    "棕色": (130, 86, 57), "brown": (130, 86, 57),
    "灰色": (130, 132, 135), "gray": (130, 132, 135),
    "藍色": (58, 93, 150), "蓝色": (58, 93, 150), "blue": (58, 93, 150),
    "红色": (177, 55, 55), "red": (177, 55, 55),
    "绿色": (70, 120, 75), "green": (70, 120, 75),
    "黄色": (215, 177, 55), "yellow": (215, 177, 55),
    "粉色": (218, 150, 164), "pink": (218, 150, 164),
}


def _technology_tokens(value: object) -> set[str]:
    """Extract branded technology markers that can be read from artwork."""
    text = str(value or "").upper()
    tokens = re.findall(r"(?:OMNI|TECH)[\s-]*[A-Z]+", text)
    return {re.sub(r"[^A-Z0-9]", "", token) for token in tokens}


def _unit(vector: object) -> np.ndarray:
    array = np.asarray(vector, dtype=np.float32).reshape(-1)
    norm = float(np.linalg.norm(array))
    if not norm or not np.isfinite(norm):
        raise ValueError("视觉模型返回无效向量")
    return array / norm


def _center_pixels(path: Path) -> np.ndarray:
    with Image.open(path) as image:
        pixels = np.asarray(image.convert("RGB").resize((80, 80)), dtype=np.float32)
    # Center region usually contains the advertised garment or shoe. Ignore
    # near-white page background, but keep pale product colors.
    pixels = pixels[20:48, 16:64].reshape(-1, 3)
    return pixels[np.min(pixels, axis=1) < 230]


def _color_evidence(pixels: np.ndarray, color: str) -> float:
    reference = COLOR_REFERENCES.get("".join(color.lower().split()).replace("-", ""))
    if reference is None:
        return 0.0
    if len(pixels) == 0:
        return 0.0
    distance = np.linalg.norm(pixels - np.asarray(reference, dtype=np.float32), axis=1)
    return float(np.mean(distance < 65))


def auto_assign(
    image_root: Path,
    sources: list[str],
    products: list[dict[str, str]],
    encoder: object | None = None,
    progress: Callable[[int, int, str], None] | None = None,
) -> list[dict[str, object]]:
    """Return one result per image. Never turn an uncertain visual guess into a SKU.

    Two-stage matching when products carry a style key (spu/产品ID): the image
    first matches a style group, then the color SKU inside that group.  Tables
    without a usable style key fall back to one-pass per-row matching.
    """
    candidate_vectors: list[dict[str, object]] = []
    if encoder is not None:
        for product in products:
            description = "，".join(str(product.get(key) or "") for key in
                                   ("brand", "color", "name", "subcategory") if product.get(key))
            concise = str(product.get("name") or product.get("subcategory") or description)
            candidate_vectors.append({
                "sku": str(product["sku"]),
                "spu": str(product.get("spu") or ""),
                "brand": str(product.get("brand") or ""),
                "detailed": _unit(encoder.text(description)),
                "concise": _unit(encoder.text(concise)),
                "color": str(product.get("color") or ""),
                "name": str(product.get("name") or ""),
                "subcategory": str(product.get("subcategory") or ""),
                "technology": str(product.get("technology") or ""),
            })
    # Group by style key.  When every key is unique the table has no useful
    # grouping and the previous one-pass matching is kept unchanged.
    grouped: dict[str, list[dict[str, object]]] = {}
    for cv in candidate_vectors:
        grouped.setdefault(cv["spu"] or cv["sku"], []).append(cv)
    two_stage = len(grouped) < len(candidate_vectors)
    style_candidates: list[dict[str, object]] = []
    if two_stage:
        for key, members in grouped.items():
            first = members[0]
            full = "，".join(part for part in
                             (first["brand"], first["name"], first["subcategory"]) if part)
            style_candidates.append({
                "spu": key, "members": members,
                "detailed": _unit(encoder.text(full)),
                "concise": _unit(encoder.text(first["name"] or first["subcategory"] or full)),
            })
    output: list[dict[str, object]] = []
    image_vectors: list[np.ndarray | None] = []
    image_scores: list[dict[str, float]] = []
    for position, source in enumerate(sources, 1):
        sku = ""
        method = ""
        reason = ""
        confidence: float | None = None
        matched_product_id = ""
        color_status = ""
        image_vector = _unit(encoder.image(image_root / source)) if encoder is not None else None
        image_vectors.append(image_vector)
        scores_by_sku: dict[str, float] = {}
        candidates: list[dict[str, object]] = []
        gap = 0.0
        if not sku and image_vector is not None and candidate_vectors:
            pixels = _center_pixels(image_root / source)
            if two_stage:
                for style in style_candidates:
                    detailed_score = float(np.dot(image_vector, style["detailed"]))
                    concise_score = float(np.dot(image_vector, style["concise"]))
                    style["score"] = (detailed_score + concise_score) / 2
                    scores_by_sku[str(style["spu"])] = style["score"]
                ranked = sorted(((float(v), key) for key, v in scores_by_sku.items()), reverse=True)
                best, proposed_spu = ranked[0]
                gap = best - ranked[1][0] if len(ranked) > 1 else 1.0
                confidence = round(best, 4)
                if best >= 0.28 and gap >= 0.05:
                    members = grouped[proposed_spu]
                    for member in members:
                        detailed_score = float(np.dot(image_vector, member["detailed"]))
                        concise_score = float(np.dot(image_vector, member["concise"]))
                        color_score = 0.45 * _color_evidence(pixels, str(member["color"]))
                        member["score2"] = (detailed_score + concise_score) / 2 + color_score
                        member["color_evidence2"] = color_score
                    member_rank = sorted(
                        ((float(m["score2"]), index) for index, m in enumerate(members)),
                        reverse=True)
                    best_m, best_index = member_rank[0]
                    lead_m = best_m - member_rank[1][0] if len(member_rank) > 1 else 1.0
                    chosen = members[best_index]
                    sku = str(chosen["sku"])
                    matched_product_id = proposed_spu
                    color_status = "ok" if lead_m >= 0.03 else "review"
                    method = "款级高置信匹配" if color_status == "ok" else "款已匹配，颜色待确认"
                    ordered = sorted(members, key=lambda m: float(m["score2"]), reverse=True)
                    candidates = [{
                        "sku": m["sku"], "name": m["name"], "subcategory": m["subcategory"],
                        "color": m["color"], "technology": m["technology"],
                        "score": round(float(m["score2"]), 4),
                        "color_evidence": round(float(m["color_evidence2"]), 4),
                    } for m in ordered[:3]]
                else:
                    reason = f"视觉匹配不够明确（综合分 {best:.3f}，领先 {gap:.3f}）"
                    ordered_styles = sorted(
                        style_candidates, key=lambda s: float(s.get("score", 0.0)), reverse=True)
                    candidates = [{
                        "sku": m["sku"], "name": m["name"], "subcategory": m["subcategory"],
                        "color": m["color"], "technology": m["technology"],
                        "score": round(float(s.get("score", 0.0)), 4), "color_evidence": 0.0,
                    } for s in ordered_styles[:3] for m in s["members"][:1]]
            else:
                for candidate in candidate_vectors:
                    detailed_score = float(np.dot(image_vector, candidate["detailed"]))
                    concise_score = float(np.dot(image_vector, candidate["concise"]))
                    color_score = 0.1 * _color_evidence(pixels, str(candidate["color"]))
                    score = (detailed_score + concise_score) / 2 + color_score
                    candidate["score"] = score
                    scores_by_sku[str(candidate["sku"])] = score
                    candidates.append({
                        key: candidate[key] for key in ("sku", "name", "subcategory", "color", "technology")
                    } | {"score": round(score, 4), "color_evidence": round(color_score, 4)})
                # Keep the unrounded score for the decision.  The rounded value is
                # only for the page, where it is easier for a person to read.
                scores = sorted(
                    ((score, sku) for sku, score in scores_by_sku.items()), reverse=True
                )
                candidates.sort(key=lambda item: scores_by_sku[str(item["sku"])], reverse=True)
                best, proposed = scores[0]
                gap = best - scores[1][0] if len(scores) > 1 else 1.0
                confidence = round(best, 4)
                if best >= 0.28 and gap >= 0.05:
                    sku, method, reason = proposed, "视觉模型高置信匹配", ""
                else:
                    reason = f"视觉匹配不够明确（综合分 {best:.3f}，领先 {gap:.3f}）"
        image_scores.append(scores_by_sku)
        if not sku and not reason:
            reason = "缺少视觉模型，无法依据图片判断对应商品"
        output.append({
            "source_path": source, "sku": sku, "image_type": "", "view": "",
            "sequence": "", "note": "",
            "match_method": method, "confidence": confidence,
            "match_status": "已匹配" if sku else "未匹配", "reason": reason,
            "match_candidates": candidates[:3],
            "candidate_gap": round(gap, 4) if scores_by_sku else None,
            "matched_product_id": matched_product_id,
            "color_status": color_status,
        })
        if progress:
            progress(position, len(sources), source)

    # A different view or detail of the same product can be less informative
    # than a clear product image. Transfer only from first-pass, clear anchors;
    # never let a guessed match become evidence for another guess.
    anchors = [(index, row["sku"], row.get("matched_product_id") or row["sku"])
               for index, row in enumerate(output) if row["sku"]]
    for index, row in enumerate(output):
        vector = image_vectors[index]
        if row["sku"] or vector is None or not anchors:
            continue
        similarities: dict[str, float] = {}
        for anchor_index, anchor_sku, anchor_key in anchors:
            anchor_vector = image_vectors[anchor_index]
            if anchor_vector is not None:
                similarities[anchor_key] = max(
                    similarities.get(anchor_key, -1.0), float(np.dot(vector, anchor_vector)))
        ranking = sorted(((score, key) for key, score in similarities.items()), reverse=True)
        if not ranking:
            continue
        nearest, proposed_key = ranking[0]
        lead = nearest - ranking[1][0] if len(ranking) > 1 else 1.0
        own_score = image_scores[index].get(proposed_key, -1.0)
        best_text_score = max(image_scores[index].values(), default=-1.0)
        if nearest >= 0.85 and lead >= 0.03 and best_text_score - own_score <= 0.03:
            if two_stage:
                members = grouped.get(proposed_key)
                if members:
                    pixel_data = _center_pixels(image_root / Path(str(row["source_path"])))
                    best_member = max(
                        members,
                        key=lambda m: (float(np.dot(vector, m["detailed"])) +
                                       float(np.dot(vector, m["concise"]))) / 2 +
                                      0.45 * _color_evidence(pixel_data, str(m["color"])))
                    row.update(sku=str(best_member["sku"]), matched_product_id=proposed_key,
                               match_method="同商品图片辅助匹配", match_status="已匹配",
                               confidence=round(own_score, 4), reason="", color_status="ok")
                    continue
            row.update(sku=proposed_key, match_method="同商品图片辅助匹配",
                       match_status="已匹配", confidence=round(own_score, 4), reason="")
    return output


def apply_technology_evidence(row: dict[str, object], products: list[dict[str, str]]) -> None:
    """Use uniquely readable product technology text as SKU evidence.

    OCR text can verify a product technology, but it never invents a SKU.  If
    the same marker belongs to multiple Excel rows, the image stays in review.
    """
    vision = row.get("vision")
    ocr_text = vision.get("ocr_text") if isinstance(vision, dict) else ""
    visible = _technology_tokens(ocr_text)
    if not visible:
        return
    matches = []
    for product in products:
        product_tokens = _technology_tokens(product.get("technology"))
        if visible and visible.issubset(product_tokens):
            matches.append(product)
    evidence = {
        "ocr_tokens": sorted(visible),
        "matched_skus": [str(product["sku"]) for product in matches],
        "status": "ambiguous" if len(matches) > 1 else "unique" if len(matches) == 1 else "no_excel_match",
    }
    row["technology_evidence"] = evidence
    if len(matches) != 1:
        return
    matched = matches[0]
    sku = str(matched["sku"])
    score_by_sku = {str(item.get("sku")): item.get("score") for item in row.get("match_candidates", [])
                    if isinstance(item, dict)}
    current = str(row.get("sku") or "")
    if not current:
        row.update(sku=sku, match_method="图中文字技术词匹配", match_status="已匹配",
                   confidence=score_by_sku.get(sku), reason="")
    elif current != sku:
        row.update(sku="", match_method="", match_status="待人工确认",
                   reason=f"视觉候选与图中文字技术词 {', '.join(sorted(visible))} 指向不同 SKU")


# 标题里的品牌花名，如【清羽2】里的 清羽2。
FLOWER_PATTERN = re.compile(r"【([^】]+)】")


def build_name_index(products: list[dict[str, str]]) -> dict[str, list[dict[str, str]]]:
    """Build 花名 -> products map from 【花名】 tokens in product titles."""
    index: dict[str, list[dict[str, str]]] = {}
    for product in products:
        match = FLOWER_PATTERN.search(str(product.get("name") or ""))
        if not match:
            continue
        flower = re.sub(r"\s+", "", match.group(1)).lower()
        if len(flower) < 2:
            continue
        index.setdefault(flower, []).append(product)
    return index


def apply_ocr_name_evidence(
    row: dict[str, object],
    products: list[dict[str, str]],
    name_index: dict[str, list[dict[str, str]]] | None = None,
    encoder: object | None = None,
    image_root: Path | None = None,
) -> None:
    """Use product names printed on the image (OCR) as style evidence.

    Matches OCR text against the 【花名】 token in product titles, then keeps a
    lock only when the OCR-hit styles overlap the CLIP top candidates with
    exactly one style.  Without that overlap nothing is locked, so short or
    generic words (e.g. 风洞 inside a description) cannot invent a SKU.
    """
    vision = row.get("vision")
    ocr_text = str(vision.get("ocr_text")) if isinstance(vision, dict) else ""
    if not ocr_text:
        return
    norm = re.sub(r"\s+", "", ocr_text).lower()
    name_index = name_index if name_index is not None else build_name_index(products)
    hit_skus: set[str] = set()
    hit_flowers: list[str] = []
    for flower, matched in name_index.items():
        if flower in norm:
            hit_skus.update(str(product["sku"]) for product in matched)
            hit_flowers.append(flower)
    if not hit_skus:
        return
    spu_of = {str(product["sku"]): str(product.get("spu") or str(product["sku"])) for product in products}
    ocr_spus = {spu_of[sku] for sku in hit_skus if sku in spu_of}
    clip_spus = {spu_of.get(str(item.get("sku")), "") for item in row.get("match_candidates", [])
                 if isinstance(item, dict) and str(item.get("sku")) in spu_of}
    overlapped = ocr_spus & clip_spus if clip_spus else ocr_spus
    status = ("unique" if len(overlapped) == 1
              else "ambiguous" if len(overlapped) > 1 else "no_overlap")
    row["name_evidence"] = {
        "ocr_names": sorted(hit_flowers),
        "matched_spus": sorted(ocr_spus),
        "overlapped_spus": sorted(overlapped),
        "status": status,
    }
    if status != "unique":
        return
    spu = next(iter(overlapped))
    members = [product for product in products
               if str(product.get("spu") or str(product["sku"])) == spu]
    if not members:
        return
    chosen: dict[str, str] = members[0]
    chosen_score: float | None = None
    if encoder is not None and image_root is not None and row.get("source_path"):
        try:
            path = image_root / Path(str(row["source_path"]))
            vector = _unit(encoder.image(path))
            pixels = _center_pixels(path)
            best_score = -1.0
            for member in members:
                description = "，".join(str(member.get(key) or "") for key in
                                       ("brand", "color", "name", "subcategory") if member.get(key))
                concise = str(member.get("name") or member.get("subcategory") or description)
                detailed_score = float(np.dot(vector, _unit(encoder.text(description))))
                concise_score = float(np.dot(vector, _unit(encoder.text(concise))))
                color_score = 0.45 * _color_evidence(pixels, str(member.get("color") or ""))
                score = (detailed_score + concise_score) / 2 + color_score
                if score > best_score:
                    best_score, chosen = score, member
            chosen_score = best_score if best_score > -1.0 else None
        except (OSError, ValueError):
            chosen, chosen_score = members[0], None
    else:
        score_by_sku = {str(item.get("sku")): float(item.get("score") or 0.0)
                        for item in row.get("match_candidates", []) if isinstance(item, dict)}
        ranked = sorted(members, key=lambda m: score_by_sku.get(str(m["sku"]), -1.0), reverse=True)
        chosen = ranked[0]
        chosen_score = score_by_sku.get(str(chosen["sku"])) or None
    sku = str(chosen["sku"])
    score_by_sku = {str(item.get("sku")): item.get("score") for item in row.get("match_candidates", [])
                    if isinstance(item, dict)}
    current = str(row.get("sku") or "")
    color_status = "ok" if len(members) == 1 else "review"
    if not current:
        row.update(sku=sku, match_method="图中文字系列词匹配", match_status="已匹配",
                   confidence=score_by_sku.get(sku) if score_by_sku.get(sku) is not None else chosen_score,
                   reason="", color_status=color_status)
    elif current != sku:
        row.update(sku="", match_method="", match_status="待人工确认",
                   reason=f"视觉候选与图中文字 {', '.join(sorted(hit_flowers))} 指向不同商品")


# 颜色词 -> 基础色 归一化表（产品表的自定义色名 + DeepSeek 输出的基础色词）
COLOR_WORD_BASES = {
    # 黑
    "黑": "黑", "黑色": "黑", "基础黑": "黑",
    # 白
    "白": "白", "白色": "白", "安踏白": "白", "象牙白": "白", "纸莎白": "白",
    "鱼肚白": "白", "粉白": "白", "白垩色": "白",
    # 灰
    "灰": "灰", "灰色": "灰", "数字雾灰": "灰", "城堡灰": "灰", "沙粒灰": "灰",
    "火山灰": "灰", "泥石灰": "灰", "粗麻灰": "灰", "草白灰": "灰", "芯片灰": "灰",
    "信鸽灰": "灰", "玄武岩灰": "灰", "雾灰": "灰", "泥沙灰": "灰", "素雾灰": "灰",
    "霜塔灰": "灰", "暖青灰": "灰", "碳素灰": "灰", "积云灰": "灰", "钢灰": "灰",
    # 蓝
    "蓝": "蓝", "蓝色": "蓝", "激昂蓝": "蓝", "湖水蓝": "蓝", "幻景蓝": "蓝",
    "碧落蓝": "蓝", "超氢蓝": "蓝", "澄澈青蓝": "蓝", "海雾蓝": "蓝", "金属亮蓝": "蓝",
    "华光蓝": "蓝", "暴风蓝": "蓝", "极光蓝": "蓝", "溶水蓝": "蓝", "蒙尘蓝": "蓝",
    "微尘蓝": "蓝", "信号蓝": "蓝", "淡钢蓝": "蓝", "淡粉蓝": "蓝", "多瑙河蓝": "蓝",
    "里约蓝": "蓝", "经典海军蓝": "蓝", "晴空蓝": "蓝", "冰爽蓝": "蓝", "深蔚蓝": "蓝",
    "灰烬蓝": "蓝", "石青蓝": "蓝", "冰冻蓝": "蓝", "迷迭蓝": "蓝", "天青石蓝": "蓝",
    "海墨蓝": "蓝", "中蓝": "蓝", "清水蓝": "蓝", "轻浅蓝": "蓝", "复古蓝": "蓝",
    "薄荷蓝": "蓝", "竞技蓝": "蓝", "氯蓝": "蓝", "夕雾蓝": "蓝", "丽湖蓝": "蓝",
    "若水蓝": "蓝", "迷雾蓝": "蓝", "浅紫蓝": "蓝", "新墨水蓝": "蓝", "深夜蓝": "蓝",
    "浅墨蓝": "蓝", "空云蓝": "蓝", "浅冰蓝": "蓝", "亮丽蓝": "蓝", "水天蓝": "蓝",
    "浅明蓝": "蓝", "淡暮蓝": "蓝", "海蓝绿": "蓝",
    # 绿
    "绿": "绿", "绿色": "绿", "荧光绿": "绿", "节草绿": "绿", "森雾绿": "绿",
    "硅藻绿": "绿", "荧光晶绿": "绿", "荧光浅青绿": "绿", "靓荧绿": "绿", "瓷绿": "绿",
    "千山绿": "绿", "浅果绿": "绿", "清凉绿": "绿", "荧光浅草绿": "绿", "曦晨绿": "绿",
    "微醺绿": "绿", "蔓藤绿": "绿", "荧光赤道绿": "绿", "荧光树冰绿": "绿", "冰晶绿": "绿",
    "荧光水绿": "绿", "淤泥绿": "绿", "田园绿": "绿", "香樟绿": "绿", "瑕绿": "绿",
    "暇绿": "绿", "墨河绿": "绿", "公主绿": "绿", "曦辰绿": "绿", "新荧光浅草绿": "绿",
    "鼠尾草绿": "绿", "荧光翠鹦色": "绿",
    # 黄
    "黄": "黄", "黄色": "黄", "金菊黄": "黄", "纯黄色": "黄", "蛋黄色": "黄",
    "清风黄": "黄", "流光黄": "黄", "鹅掌黄": "黄", "阳黄色": "黄",
    # 橙
    "橙": "橙", "橙色": "橙", "流砂橙": "橙", "暖阳橙": "橙", "彤橘色": "橙",
    "黄丹橙": "橙", "曦霞橙": "橙", "落日橙": "橙", "灯塔橙": "橙", "彩虹橙": "橙",
    "落霞橙": "橙", "琥珀橙": "橙", "鲜橙皮": "橙", "水粉橙": "橙", "绯脂橘": "橙",
    "黄橙": "橙", "荧光橘黄": "橙", "火焰橙红": "橙",
    # 红
    "红": "红", "红色": "红", "热力红": "红", "经典红": "红", "烈火红": "红",
    "荧光亮深红": "红", "荧光果红": "红", "千禧红": "红", "晨曦红": "红", "跑道红": "红",
    "丹霞红": "红", "荧光枚紫红": "红",
    # 紫
    "紫": "紫", "紫色": "紫", "神秘紫": "紫", "朋克紫": "紫", "荧光星空紫": "紫",
    "元宇宙紫": "紫", "草紫色": "紫", "浅雾紫": "紫", "朝代紫": "紫", "荧光葡萄紫": "紫",
    "迷雾紫": "紫", "暮紫色": "紫", "鸢尾紫": "紫", "宫紫": "紫",
    # 粉
    "粉": "粉", "粉色": "粉", "清水粉": "粉", "暗香粉": "粉", "雾玫粉": "粉",
    "水果粉": "粉", "水粉色": "粉", "淡粉红": "粉",
    # 棕
    "棕": "棕", "棕色": "棕", "瞳褐色": "棕", "桑褐色": "棕", "枣褐色": "棕",
    "浅胡桃色": "棕", "粉末可可": "棕", "深灰棕": "棕", "烟灰棕": "棕",
    # 米 / 青 / 银 / 金
    "米": "米", "米色": "米", "颗粒米黄": "米", "淡漠色": "米",
    "青": "青", "青色": "青", "鱼目青": "青", "冰青绿": "青",
    "银": "银", "银色": "银", "金属钛": "银",
    "金": "金", "金色": "金", "鎏金": "金", "古铜金": "金",
    "荧光色": "荧光",
}


def color_name_bases(color_full: str) -> set[str]:
    """Split a catalogue color like 黑/玄武岩灰 into base color tags."""
    bases: set[str] = set()
    for part in str(color_full or "").split("/"):
        key = "".join(part.split()).lower()
        base = COLOR_WORD_BASES.get(key)
        if base:
            bases.add(base)
            continue
        if key.startswith("荧光") and len(key) > 2:
            base = COLOR_WORD_BASES.get(key[2:])
            if base:
                bases.add(base)
    return bases


def apply_vision_color_evidence(row: dict[str, object], products: list[dict[str, str]]) -> None:
    """Use the selected vision model's visible_colors to check the color SKU.

    Only changes the SKU when one member of the matched style overlaps the
    visible colors strictly more than every other member; otherwise the row
    stays in review so a wrong guess cannot be written as a SKU.
    """
    vision = row.get("vision")
    if not isinstance(vision, dict):
        return
    colors = [str(c).strip() for c in (vision.get("visible_colors") or []) if str(c).strip()]
    if not colors:
        return
    vision_bases = {base for base in
                    (COLOR_WORD_BASES.get("".join(c.split()).lower()) for c in colors)
                    if base}
    if not vision_bases:
        return
    spu = str(row.get("matched_product_id") or "")
    members = ([p for p in products if str(p.get("spu") or str(p["sku"])) == spu]
               if spu else [])
    if not members:
        sku = str(row.get("sku") or "")
        members = [p for p in products if str(p["sku"]) == sku]
        if not members:
            return
    scored = sorted(
        ((len(color_name_bases(str(m.get("color") or "")) & vision_bases), m)
         for m in members), key=lambda x: x[0], reverse=True)
    best_overlap, best_member = scored[0]
    second_overlap = scored[1][0] if len(scored) > 1 else -1
    status = ("match" if best_overlap > 0 and best_overlap > second_overlap
              else "ambiguous" if best_overlap > 0 else "no_match")
    row["vision_color_evidence"] = {
        "visible_colors": colors,
        "vision_bases": sorted(vision_bases),
        "best_sku": str(best_member["sku"]),
        "best_overlap": best_overlap,
        "second_overlap": second_overlap,
        "status": status,
    }
    if status != "match":
        return
    current = str(row.get("sku") or "")
    if current:
        if current != str(best_member["sku"]):
            row.update(sku=str(best_member["sku"]), color_status="ok",
                       match_method=str(row.get("match_method") or "") + "+图中颜色确认")
        else:
            row["color_status"] = "ok"
