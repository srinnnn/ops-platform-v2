"""Persist upload pool IDs in the existing local DAM configuration."""
import json
import os
from pathlib import Path
import re
import tempfile
import threading

_lock = threading.Lock()
MAX_ID = 9007199254740991

def folder_id(value):
    if isinstance(value, bool) or not isinstance(value, (int, str)):
        raise ValueError('图池 ID 必须是正整数')
    text = str(value).strip()
    if not re.fullmatch(r'[1-9][0-9]{0,15}', text) or int(text) > MAX_ID:
        raise ValueError('图池 ID 必须是有效的正整数')
    return int(text)

def _ids(config):
    values = config.get('allowed_folder_ids', [])
    if not isinstance(values, list):
        raise ValueError('图池白名单配置格式无效，请联系维护人员')
    return list(dict.fromkeys(folder_id(v) for v in values))

def status(module):
    with _lock:
        try:
            return {'folder_ids': _ids(module.load_config())}
        except ValueError:
            raise
        except Exception as exc:
            raise ValueError('无法读取 DAM 本机配置，请检查配置文件') from exc

def add(module, value):
    selected = folder_id(value)
    with _lock:
        temp_path = None
        try:
            config = module.load_config()
            ids = _ids(config)
            added = selected not in ids
            if added:
                ids.append(selected)
                config['allowed_folder_ids'] = ids
                target = Path(module.CONFIG_PATH)
                with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8',
                        prefix='.dam-pools-', suffix='.tmp', dir=target.parent, delete=False) as handle:
                    temp_path = Path(handle.name)
                    json.dump(config, handle, ensure_ascii=False, indent=2)
                    handle.write('\n')
                    handle.flush()
                    os.fsync(handle.fileno())
                os.replace(temp_path, target)
            return {'folder_ids': ids, 'folder_id': selected, 'added': added}
        except ValueError:
            raise
        except Exception as exc:
            raise ValueError('图池 ID 保存失败，请检查 DAM 本机配置及写入权限') from exc
        finally:
            if temp_path is not None and temp_path.exists():
                temp_path.unlink()
