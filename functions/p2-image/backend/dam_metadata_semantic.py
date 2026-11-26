"""Conservative semantic matching from query phrases to catalogue metadata.

The image CLIP model is not a general text embedding model.  This module only
uses it inside a metadata field, and accepts a mapping when the best candidate
has both a high score and a clear lead over the runner-up.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Iterable

import numpy as np


VALUE_LABELS = {
    "color": {
        "BLACK": "黑色",
        "WHITE": "白色",
        "OFFWHITE": "米白色",
        "BROWNYELLOW": "棕黄色",
        "GREY": "灰色",
        "BLUE": "蓝色",
        "RED": "红色",
        "GREEN": "绿色",
        "YELLOW": "黄色",
        "PINK": "粉色",
    },
}

# These thresholds were measured against the bundled Chinese-CLIP model.  A
# low margin means the model cannot distinguish two catalogue values reliably.
FIELD_LIMITS = {
    "color": (0.90, 0.015),
    "subcategory": (0.80, 0.06),
}

_COLOR_PHRASE = re.compile(
    r"[\u4e00-\u9fff]{0,4}(?:色|白|黑|灰|蓝|红|绿|黄|粉|紫|棕)"
)
_PRODUCT_PHRASE = re.compile(
    r"[\u4e00-\u9fffA-Za-z0-9-]{0,8}(?:外套|夹克|冲锋衣|裤|鞋|靴|上衣|衬衫|T恤|速干衣|护具|护膝|护腕|护踝|护腰|泳装|泳衣|泳裤|泳镜|泳帽|泳圈|浮板|帽子|袜子|背包|裙子|马甲|背心|套装|羽绒服|棉鞋|拖鞋|衫|帽|袜|包|袋|裙|套|衣|球|拍|绳|杯|巾|带|扣|鞋垫|冰袖|口罩|头带|内裤|行李箱)"
)


def _normal(vector: object) -> np.ndarray:
    value = np.asarray(vector, dtype=np.float32).reshape(-1)
    norm = float(np.linalg.norm(value))
    if not value.size or not np.isfinite(value).all() or norm == 0:
        raise ValueError("元数据语义模型返回了无效向量")
    return value / norm


def _longest_match(pattern: re.Pattern[str], query: str) -> str:
    matches = [item.group(0).strip() for item in pattern.finditer(query)]
    return max(matches, key=len, default="")


class MetadataSemanticMatcher:
    """Resolve unfamiliar wording to values that already exist in the index."""

    def __init__(self, catalog: dict[str, list[str]], encoder: Callable[[str], object]):
        self.catalog = {key: tuple(values) for key, values in catalog.items()}
        self.encoder = encoder
        self._candidate_vectors: dict[str, tuple[tuple[str, ...], np.ndarray]] = {}

    def _phrase(self, field: str, query: str) -> str:
        if field == "color":
            return _longest_match(_COLOR_PHRASE, query)
        if field == "subcategory":
            return _longest_match(_PRODUCT_PHRASE, query)
        return ""

    def _vectors(self, field: str, values: Iterable[str]) -> tuple[tuple[str, ...], np.ndarray]:
        candidates = tuple(values)
        cached = self._candidate_vectors.get(field)
        if cached and cached[0] == candidates:
            return cached
        labels = VALUE_LABELS.get(field, {})
        vectors = np.vstack([
            _normal(self.encoder(labels.get(value.upper(), value))) for value in candidates
        ])
        result = candidates, vectors
        self._candidate_vectors[field] = result
        return result

    def resolve(self, query: str, skip_fields: Iterable[str] = ()) -> list[dict[str, object]]:
        skipped = set(skip_fields)
        matches: list[dict[str, object]] = []
        for field, (minimum, minimum_margin) in FIELD_LIMITS.items():
            if field in skipped:
                continue
            values = self.catalog.get(field, ())
            if len(values) < 2:
                continue
            phrase = self._phrase(field, query)
            if len(phrase) < 2:
                continue
            candidates, vectors = self._vectors(field, values)
            scores = vectors @ _normal(self.encoder(phrase))
            order = np.argsort(scores)[::-1]
            best_index = int(order[0])
            runner_up = float(scores[int(order[1])])
            score = float(scores[best_index])
            margin = score - runner_up
            if score < minimum or margin < minimum_margin:
                continue
            value = candidates[best_index]
            matches.append({
                "field": field,
                "term": phrase,
                "values": [value],
                "display_value": VALUE_LABELS.get(field, {}).get(value.upper(), value),
                "confidence": round(score, 4),
                "margin": round(margin, 4),
                "match_type": "semantic",
            })
        return matches
