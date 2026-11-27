"""Deterministic block proposals and semantic field reuse, never price-rule inference."""
import hashlib
import json
import re

from openpyxl.utils.cell import column_index_from_string, get_column_letter, range_boundaries


def signature(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def describe_blocks(sheet, candidates):
    cells = sheet["cells"]
    anchors = sorted(candidates["item_id"], key=lambda c: (c["header_row"], column_index_from_string(c["column"])))
    blocks = []
    for anchor in anchors:
        col = column_index_from_string(anchor["column"])
        # Neighbouring identifier headers on the same header band bound parallel tables.
        neighbours = [c for c in anchors if abs(c["header_row"] - anchor["header_row"]) <= 2]
        right = min([column_index_from_string(c["column"]) for c in neighbours if column_index_from_string(c["column"]) > col], default=16385) - 1
        left = col if any(column_index_from_string(c["column"]) < col for c in neighbours) else 1
        next_header = min([c["header_row"] for c in anchors if c["column"] == anchor["column"] and c["header_row"] > anchor["header_row"]], default=1048577)
        id_rows = set()
        for address, cell in cells.items():
            match = re.fullmatch(re.escape(anchor["column"]) + r"(\d+)", address)
            if match and anchor["header_row"] < int(match[1]) < next_header and cell.get('type')!='e' and re.fullmatch(r"\d{5,30}", str(cell.get("value", ""))):
                id_rows.add(int(match[1]))
        for merged in sheet.get("merges", []):
            x1, y1, x2, y2 = range_boundaries(merged)
            if x1 == x2 == col and anchor["header_row"] < y1 <= y2 < next_header and y2 - y1 <= 10000:
                top = cells.get(f"{anchor['column']}{y1}", {})
                if top.get('type')!='e' and re.fullmatch(r"\d{5,30}", str(top.get("value", ""))):
                    # Expand only explicit, bounded, single-column identifier merges.
                    id_rows.update(range(y1, y2 + 1))
        if not id_rows:
            continue
        start, end = min(id_rows), max(id_rows)
        headers = {key: [c for c in values if left <= column_index_from_string(c["column"]) <= right
                        and max(1, anchor["header_row"] - 2) <= c["header_row"] < start]
                   for key, values in candidates.items()}
        # The identifier itself must not come from a different header band.
        headers["item_id"] = [anchor]
        descriptor = {key: sorted(c["normalized_label"] for c in values) for key, values in headers.items() if values}
        unique = {key: values[0]["column"] for key, values in headers.items() if len(values) == 1}
        ambiguous = [key for key, values in headers.items() if len(values) > 1]
        identifier = signature({"anchor": anchor["cell"], "left": left, "right": right})[:20]
        block = {"id": identifier, "anchor": anchor["cell"], "label": f"{anchor['cell']} · {start}—{end}行 · {len(id_rows)}条商品行",
                 "start_row": start, "end_row": end, "item_rows": len(id_rows), "left_column": left, "right_column": right,
                 "candidates": headers, "columns": unique, "ambiguous_fields": ambiguous,
                 "semantic_signature": signature(descriptor), "reuse": None}
        if len(id_rows) < end - start + 1 and end - start <= 10000:
            block["row_numbers"] = sorted(id_rows)
        blocks.append(block)
    return blocks


def mapping_template(block, columns):
    fields = {}
    for key, col in columns.items():
        if not col:
            continue
        choices = [c for c in block["candidates"].get(key, []) if c["column"] == col]
        if len(choices) != 1:
            return None
        fields[key] = choices[0]["normalized_label"]
    return {"version": 1, "semantic_signature": block["semantic_signature"], "fields": fields}


def suggest_reuse(block, mappings):
    proposals = []
    for saved in mappings:
        template = saved.get("template")
        if not template or template.get("semantic_signature") != block["semantic_signature"]:
            continue
        columns = {}
        for key, label in template["fields"].items():
            options = [c for c in block["candidates"].get(key, []) if c["normalized_label"] == label]
            if len(options) != 1:
                break
            columns[key] = options[0]["column"]
        else:
            proposals.append((saved["id"], columns))
    if not proposals:
        return None
    # Different confirmations choosing different semantic fields require a fresh choice.
    if len({json.dumps(cols, sort_keys=True) for _, cols in proposals}) != 1:
        return None
    return {"mapping_id": proposals[0][0], "columns": proposals[0][1],
            "meaning": "仅复用已确认的字段语义；本期优惠顺序、空白含义和价格规则仍须确认"}
