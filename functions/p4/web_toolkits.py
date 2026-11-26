"""Read-only catalogue of operator-published employee tools for the Bioré pilot."""

import hashlib
import json
from pathlib import Path
import re

from fastapi import HTTPException
from starlette.responses import StreamingResponse

from .web_authority import BRAND

COMPONENTS = {"biore-worker": "碧柔本机执行程序", "biore-chrome": "碧柔 Chrome 采集插件"}


class BrandToolkit:
    def __init__(self, directory):
        self.root = Path(directory).resolve() if directory else None

    def items(self):
        catalog = self.root / "catalog.json" if self.root else None
        entries = {}
        if catalog and catalog.is_file():
            try:
                data = json.loads(catalog.read_bytes())
                if data["brand_id"] != BRAND:
                    raise ValueError("brand mismatch")
                for item in data["items"]:
                    name = item["id"]
                    if (
                        name not in COMPONENTS
                        or name in entries
                        or not isinstance(item["version"], str)
                        or not re.fullmatch(r"[0-9A-Za-z][.0-9A-Za-z_-]{0,63}", item["version"])
                        or not re.fullmatch(r"[0-9a-f]{64}", item["sha256"])
                        or type(item["size"]) is not int
                        or not 0 < item["size"] <= 2**31
                    ):
                        raise ValueError("invalid component")
                    if not (self.root / (item["sha256"] + ".zip")).is_file():
                        continue
                    entries[name] = {k: item[k] for k in ("version", "sha256", "size")}
            except (KeyError, TypeError, ValueError, OSError) as error:
                raise HTTPException(503, "TOOLKIT_CATALOG_INVALID") from error
        return [
            {
                "id": k,
                "name": v,
                "version": None,
                "size": None,
                "sha256": None,
                "available": k in entries,
                "path": f"/api/p4/v2/toolkits/{k}/content" if k in entries else None,
                **entries.get(k, {}),
            }
            for k, v in COMPONENTS.items()
        ]

    def download(self, component):
        item = next((x for x in self.items() if x["id"] == component and x["available"]), None)
        if item is None:
            raise HTTPException(404, "COMPONENT_NOT_PUBLISHED")
        path = self.root / (item["sha256"] + ".zip")
        if path.resolve().parent != self.root:
            raise HTTPException(503, "TOOLKIT_FILE_INVALID")
        stream = path.open("rb")
        try:
            sha = hashlib.file_digest(stream, "sha256").hexdigest()
            stream.seek(0, 2)
            if sha != item["sha256"] or stream.tell() != item["size"]:
                raise HTTPException(503, "TOOLKIT_INTEGRITY_ERROR")
            stream.seek(0)
        except BaseException:
            stream.close()
            raise

        def chunks():
            with stream:
                yield from iter(lambda: stream.read(65536), b"")

        return StreamingResponse(
            chunks(),
            media_type="application/zip",
            headers={
                "Content-Disposition": f'attachment; filename="{component}-{item["version"]}.zip"',
                "Cache-Control": "private, no-store",
                "Content-Length": str(item["size"]),
            },
        )
