"""Task-local I1 column aliases; the uploaded workbook remains immutable."""
import json
import os
from contextvars import ContextVar
from pathlib import Path

current_aliases = ContextVar("i1_dictionary_aliases", default={})


def i1_headers(headers, *, require_sources=False):
    aliases = current_aliases.get()
    if not aliases:
        return headers
    names = [str(header).strip() if header is not None else "" for header in headers]
    if require_sources and not aliases.keys() <= set(names):
        raise ValueError("I1 输入缺少已固定字典指定的来源列")
    mapped = [aliases.get(name, header) for name, header in zip(names, headers)]
    for canonical in aliases.values():
        if mapped.count(canonical) > 1:
            raise ValueError(f"I1 字典映射与输入表头冲突：{canonical}")
    return mapped


def local_bindings():
    from p1_platform.dictionary import DictionaryPending

    try:
        config = json.loads(Path(os.environ["BIORE_I1_DICTIONARY_BINDINGS"]).read_text(encoding="utf-8"))
        if not isinstance(config, list) or not config:
            raise ValueError
        required = ("mapping_id", "field_id", "header", "type_unit", "rule")
        if any(not isinstance(row, dict) or any(not isinstance(row.get(k), str)
               or (k != "rule" and not row[k].strip()) for k in required) for row in config):
            raise ValueError
        if any(len({row[k] for row in config}) != len(config) for k in ("header", "mapping_id")):
            raise ValueError
        return config
    except (OSError, KeyError, ValueError):
        raise DictionaryPending("等待已批准的 I1 字段关联配置") from None


def select_aliases(catalog, report, bindings, known_headers):
    from p1_platform.dictionary import DictionaryPending

    aliases = {}
    for approved in bindings:
        matching = [r for r in catalog["mappings"] if isinstance(r, dict) and
                    r.get("mapping_id") == approved["mapping_id"] and r.get("report") == report]
        if len(matching) != 1 or matching[0].get("status") != "confirmed":
            raise DictionaryPending("目标报表缺少唯一且已确认的来源映射")
        row = matching[0]
        source = row.get("source_field")
        if (approved["header"] not in known_headers or not isinstance(source, str)
                or not source.strip() or source.strip() in aliases or
                any(row.get(k) != approved[k] for k in ("field_id", "type_unit", "rule"))):
            raise DictionaryPending("字典字段、单位或规则与已批准的 I1 口径不一致")
        aliases[source.strip()] = approved["header"]
    return aliases
