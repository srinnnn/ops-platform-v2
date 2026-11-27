"""Provider switching must preserve output shape and isolate cached results."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from dam_vision_enricher import analyze_image, parse_vision_content, resolve_vision_config
from image_naming_ui.server import successful_vision_by_hash


class VisionProviderTests(unittest.TestCase):
    def test_qwen_request_uses_its_endpoint_key_and_non_thinking_json(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            image = Path(directory) / "sample.png"
            image.write_bytes(b"not-decoded-by-the-request-builder")
            response = SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(
                content='{"image_type":"POSTER","visible_colors":["蓝色"]}'))])
            with patch.dict("os.environ", {"DASHSCOPE_API_KEY": "test-key"}), \
                 patch("openai.OpenAI") as client_class:
                client = client_class.return_value
                client.chat.completions.create.return_value = response
                result = analyze_image(image, "qwen", "qwen3-vl-plus")
            self.assertEqual(result["provider"], "qwen")
            self.assertEqual(result["model"], "qwen3-vl-plus")
            self.assertEqual(result["image_type"], "POSTER")
            self.assertEqual(result["visible_colors"], ["蓝色"])
            self.assertEqual(client_class.call_args.kwargs["api_key"], "test-key")
            self.assertIn("dashscope.aliyuncs.com", client_class.call_args.kwargs["base_url"])
            self.assertEqual(client.chat.completions.create.call_args.kwargs["extra_body"],
                             {"enable_thinking": False})

    def test_deepseek_default_remains_available(self) -> None:
        config = resolve_vision_config()
        self.assertEqual((config["provider"], config["model"]),
                         ("deepseek", "deepseek-flash"))
        result = parse_vision_content('{"view":"SIDE"}')
        self.assertEqual((result["provider"], result["model"]),
                         ("deepseek", "deepseek-flash"))

    def test_unknown_provider_and_invalid_model_are_rejected(self) -> None:
        with self.assertRaises(ValueError):
            resolve_vision_config("unknown")
        with self.assertRaises(ValueError):
            resolve_vision_config("qwen", "bad model name")

    def test_prior_vision_is_not_reused_by_another_model(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "image.png").write_bytes(b"test-image")
            job = {"images_dir": str(root), "rows": [
                {"source_path": "image.png", "vision":
                 {"model": "deepseek-flash", "image_type": "POSTER"}},
            ]}
            self.assertEqual(len(successful_vision_by_hash(job, "deepseek", "deepseek-flash")), 1)
            self.assertEqual(successful_vision_by_hash(job, "qwen", "qwen3-vl-plus"), {})


if __name__ == "__main__":
    unittest.main()
