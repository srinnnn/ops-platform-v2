"""Exercise the existing P2 matcher using only offline demonstration records."""
from contextlib import closing
import hashlib
import json
from pathlib import Path
import re
import sqlite3
import sys
from tempfile import TemporaryDirectory

import numpy as np

sys.path.insert(0, sys.argv[1])
from dam_vector_store import initialize_db, search


def find(sku):
    if not isinstance(sku, str) or not re.fullmatch("[A-Za-z0-9_-]{1,64}", sku):
        raise ValueError("请输入有效的货号")
    with TemporaryDirectory() as folder:
        database = Path(folder) / "assets.sqlite"
        with closing(sqlite3.connect(database)) as conn, conn:
            initialize_db(conn)
            conn.executemany("INSERT INTO config VALUES (?, ?)", [
                ("schema_version", "2"), ("metric", "cosine_normalized"), ("dimension", "2"),
            ])
            for index, (product, view) in enumerate([("DEMO-01", "FRONT"), ("DEMO-01", "SIDE"), ("DEMO-02", "FRONT")]):
                filename = f"SAMPLE_{product}_{view}.jpg"
                metadata = {"brand_code": "SAMPLE", "product_id": product, "view": view}
                vector = np.array([1, 0] if view == "FRONT" else [0, 1], dtype=np.float32)
                conn.execute("INSERT INTO images VALUES (?, ?, ?, ?, ?)", (
                    filename, str(index), hashlib.sha256(filename.encode()).hexdigest(),
                    json.dumps(metadata), vector.tobytes(),
                ))
        rows = search(database, np.array([1, 0]), {"brand_code": "SAMPLE", "product_id": sku}, 20)
        return {"query": sku, "results": rows}


if __name__ == "__main__":
    print(json.dumps(find(json.load(sys.stdin)["sku"])))
