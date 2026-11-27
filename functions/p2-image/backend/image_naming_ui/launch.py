"""Launch the current server with this Windows workspace's local paths."""
from pathlib import Path
import os

ROOT = Path(__file__).resolve().parents[1]
os.environ.setdefault("DAM_DATA_DIR", str(ROOT / "image_naming_ui" / "data"))
os.environ.setdefault("DAM_WORKBOOK", str(ROOT / "商品表.xlsx"))
os.environ.setdefault("DAM_HUOPAN_FILE", str(ROOT / "安踏儿童中秋国庆货盘.xlsx"))
os.environ.setdefault("DAM_MODEL_DIR", str(ROOT / "models" / "chinese-clip-vit-base-patch16"))
os.environ.setdefault("DAM_CONTROL_SERVER_PY", str(ROOT / "dam_control_center" / "server.py"))
existing_config = Path(r"D:\宝尊\dam_control_center\dam_control.local.json")
if existing_config.is_file():
    os.environ.setdefault("DAM_CONTROL_CONFIG", str(existing_config))
os.environ.setdefault("DAM_AUTH_DB", str(Path(os.environ["DAM_DATA_DIR"]) / "auth" / "accounts.sqlite"))

if __name__ == "__main__":
    from server import main
    main()
