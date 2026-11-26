"""Switchable cloud image analysis for the naming workbench.

The selected provider supplies only visible image attributes. Product identity and product
attributes continue to come from CLIP matching and the product workbook.
"""

from __future__ import annotations

import base64
import io
import json
import mimetypes
import os
import re
import time
from pathlib import Path
from typing import Any


VISION_PROVIDERS = {
    "deepseek": {
        "label": "DeepSeek",
        "default_model": "deepseek-flash",
        "key_env": "DEEPSEEK_API_KEY",
        "base_url": "https://api.deepseek.com",
    },
    "qwen": {
        "label": "Qwen",
        "default_model": "qwen3-vl-plus",
        "key_env": "DASHSCOPE_API_KEY",
        "base_url": "https://dashscope.aliyuncs.com/compatible-mode/v1",
    },
}
IMAGE_TYPES = {"PRODUCT", "MODEL", "DETAIL", "POSTER", "SIZECHART", "PACKAGING", "SWATCH", "CUTOUT"}
VIEWS = {"FRONT", "SIDE", "BACK"}
COMPOSITIONS = {"CENTERED", "FULLBODY", "HALFBODY", "CLOSEUP", "FLATLAY", "LEFTSPACE", "RIGHTSPACE"}
TONES = {"LIGHT", "DARK", "WARM", "COOL", "NEUTRAL", "HIGHCONTRAST", "LOWCONTRAST"}
PROMPT = """请只根据这张图片可见的内容作判断，不要猜测 SKU、品牌、季节或产品表信息。
请只返回一个 JSON 对象，不要加 Markdown 或解释。字段如下：
image_type：只能是 PRODUCT（单件商品展示）、MODEL（模特穿着展示）、DETAIL（局部细节）、POSTER（宣传海报）、SIZECHART（尺码图）、PACKAGING（包装）、SWATCH（色卡）、CUTOUT（抠图）之一；不能确定时填空字符串。
view：只有能确定主商品的拍摄方向时才填 FRONT、SIDE、BACK；局部特写、多人或多件商品导致方向不清时填空字符串。
detail_part：清楚可见的局部部位，使用简短英文大写代码，例如 COLLAR、POCKET、ZIPPER、LOGO、CUFF、HOOD、SOLE、UPPER、FABRIC；不确定时填空字符串。
composition：只能是 CENTERED（居中）、FULLBODY（全身）、HALFBODY（半身）、CLOSEUP（近景）、FLATLAY（平铺）、LEFTSPACE（左侧留白）、RIGHTSPACE（右侧留白）之一；不确定时填空字符串。
tone：只能是 LIGHT（明亮）、DARK（暗调）、WARM（暖调）、COOL（冷调）、NEUTRAL（中性）、HIGHCONTRAST（高对比）、LOWCONTRAST（低对比）之一；不确定时填空字符串。
visible_products：图片里可见的商品种类数组，例如["外套", "帽子"]；不推断具体 SKU。
visible_colors：主商品上最明显且能确定的 1 到 3 个颜色名称数组，例如["蓝色","黑色"]；只使用这些基础色词：黑色、白色、灰色、红色、橙色、黄色、绿色、蓝色、紫色、粉色、棕色、米色、青色、银色、金色、荧光色；不确定时返回空数组。
ocr_text：仅填写图片中确实能读清的文字；没有或不清楚时填空字符串。
description：一句简短的中文画面描述。
不要为了填满字段而猜测。"""


def _short_text(value: Any, limit: int) -> str:
    return value.strip()[:limit] if isinstance(value, str) else ""


def vision_provider_options() -> list[dict[str, object]]:
    """Expose provider availability, never the server-side API keys."""
    return [{"id": name, "label": config["label"],
             "default_model": config["default_model"],
             "available": bool(os.environ.get(config["key_env"], "").strip())}
            for name, config in VISION_PROVIDERS.items()]


def resolve_vision_config(provider: str = "deepseek", model: str = "") -> dict[str, str]:
    provider = provider.strip().lower()
    if provider not in VISION_PROVIDERS:
        raise ValueError("图片分析服务商只支持 DeepSeek 或 Qwen")
    config = VISION_PROVIDERS[provider]
    selected_model = model.strip() or config["default_model"]
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._/-]{0,79}", selected_model):
        raise ValueError("图片分析模型名称无效")
    base_url = (os.environ.get("DASHSCOPE_BASE_URL", "").strip()
                if provider == "qwen" else "") or config["base_url"]
    return {"provider": provider, "label": config["label"],
            "model": selected_model, "key_env": config["key_env"],
            "base_url": base_url}


def parse_vision_content(content: Any, provider: str = "deepseek",
                         model: str = "deepseek-flash") -> dict[str, object]:
    """Normalize the model's JSON response and reject unsupported values."""
    if isinstance(content, list):
        text = "\n".join(_short_text(item.get("text"), 4000) for item in content
                         if isinstance(item, dict) and "text" in item).strip()
    elif isinstance(content, dict):
        text = content
    else:
        text = _short_text(content, 4000)

    parsed: dict[str, Any] | None = text if isinstance(text, dict) else None
    if isinstance(text, str):
        candidate = text.strip()
        if candidate.startswith("```"):
            lines = candidate.splitlines()
            if len(lines) >= 3 and lines[-1].strip() == "```":
                candidate = "\n".join(lines[1:-1]).strip()
        try:
            value = json.loads(candidate)
            if isinstance(value, dict):
                parsed = value
        except json.JSONDecodeError:
            pass

    if parsed is None:
        parsed = {"description": text if isinstance(text, str) else ""}
    if "content" in parsed and "description" not in parsed:
        nested = parsed["content"]
        parsed = parse_vision_content(nested, provider, model)

    kind = _short_text(parsed.get("image_type"), 30).upper()
    view = _short_text(parsed.get("view"), 30).upper()
    detail_part = _short_text(parsed.get("detail_part"), 60).upper()
    composition = _short_text(parsed.get("composition"), 30).upper()
    tone = _short_text(parsed.get("tone"), 30).upper()
    products = parsed.get("visible_products")
    colors_raw = parsed.get("visible_colors")
    if isinstance(colors_raw, str):
        colors_raw = [part.strip() for part in colors_raw.replace("，", ",").split(",")]
    color_list = ([_short_text(item, 20) for item in colors_raw[:3]]
                  if isinstance(colors_raw, list) else [])
    return {
        "provider": provider,
        "model": model,
        "image_type": kind if kind in IMAGE_TYPES else "",
        "view": view if view in VIEWS else "",
        "detail_part": detail_part if detail_part.replace("-", "").isalnum() and detail_part.isascii() else "",
        "composition": composition if composition in COMPOSITIONS else "",
        "tone": tone if tone in TONES else "",
        "visible_products": [_short_text(item, 60) for item in products[:12]
                             if _short_text(item, 60)] if isinstance(products, list) else [],
        "visible_colors": [c for c in color_list if c],
        "ocr_text": _short_text(parsed.get("ocr_text"), 500),
        "description": _short_text(parsed.get("description"), 500),
    }


def _encode_for_api(image_path: Path, mime: str) -> tuple[str, str]:
    """Shrink and recompress the image before upload; the local file is untouched.

    Falls back to the original bytes when the file cannot be decoded by PIL.
    """
    max_side = int(os.environ.get("VISION_IMAGE_MAX_SIDE", "1280"))
    try:
        from PIL import Image, ImageOps
        with Image.open(image_path) as original:
            image = ImageOps.exif_transpose(original)
            if max(image.size) > max_side:
                image.thumbnail((max_side, max_side))
            if image.mode in {"RGBA", "LA", "P"}:
                rgba = image.convert("RGBA")
                background = Image.new("RGB", rgba.size, "white")
                background.paste(rgba, mask=rgba.getchannel("A"))
                image = background
            elif image.mode != "RGB":
                image = image.convert("RGB")
            buffer = io.BytesIO()
            image.save(buffer, format="JPEG", quality=85)
            data = base64.b64encode(buffer.getvalue()).decode("ascii")
        return "image/jpeg", data
    except Exception:
        return mime, base64.b64encode(image_path.read_bytes()).decode("ascii")


def analyze_image(image_path: Path, provider: str = "deepseek",
                  model: str = "") -> dict[str, object]:
    """Send one local JPG/PNG to the selected provider with a server-only key."""
    config = resolve_vision_config(provider, model)
    api_key = os.environ.get(config["key_env"], "").strip()
    if not api_key:
        raise ValueError(f"未设置 {config['key_env']}；{config['label']} 图片识别尚未启用")
    mime = mimetypes.guess_type(image_path.name)[0]
    if mime not in {"image/jpeg", "image/png"}:
        raise ValueError("云端图片识别只接受当前工作台支持的 JPG/JPEG/PNG")
    try:
        from openai import OpenAI
    except ImportError as exc:
        raise ValueError("当前 Python 环境未安装 openai SDK") from exc

    send_mime, image_data = _encode_for_api(image_path, mime)
    client = OpenAI(api_key=api_key, base_url=config["base_url"])
    messages = [{"role": "user", "content": [
        {"type": "text", "text": PROMPT},
        {"type": "image_url", "image_url": {"url": f"data:{send_mime};base64,{image_data}"}},
    ]}]
    last_error: Exception | None = None
    for attempt in range(3):
        try:
            request = {"model": config["model"], "messages": messages,
                       "response_format": {"type": "json_object"}}
            if config["provider"] == "qwen":
                request["extra_body"] = {"enable_thinking": False}
            response = client.chat.completions.create(**request)
            content = response.choices[0].message.content
            if not content:
                raise ValueError("响应内容为空")
            return parse_vision_content(content, config["provider"], config["model"])
        except Exception as exc:
            last_error = exc
            if attempt < 2:
                time.sleep(2 ** attempt)
    raise ValueError(f"{config['label']} 请求失败：{type(last_error).__name__}") from last_error
