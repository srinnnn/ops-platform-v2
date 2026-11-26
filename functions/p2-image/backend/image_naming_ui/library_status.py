"""Read-only, cross-brand library diagnostics; never starts model inference."""
from array import array
from contextlib import closing
from datetime import datetime, timezone
import json
import hashlib
import math
from pathlib import Path
import sqlite3


def read_db(path):
    db = sqlite3.connect(path.resolve().as_uri() + '?mode=ro', uri=True, timeout=2)
    db.execute('PRAGMA query_only=ON')
    return db


def inspect_brand(root, brand):
    code = brand['code']
    if not code.isascii() or not code.isalnum() or code != code.upper():
        raise ValueError('品牌编码无效')
    folder = root if code == 'ANTA' else root / 'brands' / code / 'data'
    result = dict(name=brand['name'], code=code, built=False, vectorOK=None,
                  metadataIssues=None, count=None, vectorUpdated=None, metadataUpdated=None,
                  state='warning', label='检查失败', reason='', checks={})
    try:
        indexes = folder / 'vector_indexes'
        marker = folder / 'active_vector_db.txt'
        if marker.is_file() and marker.read_text('utf-8').strip():
            name = marker.read_text('utf-8').strip()
            if Path(name).name != name or '/' in name or '\\' in name or not name.endswith('.sqlite'):
                raise ValueError('当前向量库配置无效')
            database = indexes / name
            if not database.is_file():
                raise ValueError('当前选中的向量库文件不存在')
        else:
            candidates = [p for p in indexes.glob('images_*.sqlite')
                          if '.backup' not in p.name.lower()]
            if not candidates:
                result.update(count=0, state='empty', label='尚未建库', reason='尚未建立图片向量库。')
                return result
            database = max(candidates, key=lambda p: p.stat().st_mtime_ns)
        result['built'] = True
        known = None
        catalog = folder / 'product_catalog.sqlite'
        if catalog.is_file():
            with closing(read_db(catalog)) as db:
                tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
                if 'products' in tables:
                    rows = db.execute('SELECT brand,sku FROM products').fetchall()
                    if rows:
                        known = {(str(b).upper(), str(s).upper()) for b, s in rows}
        with closing(read_db(database)) as db:
            check = db.execute('PRAGMA quick_check(1)').fetchone()[0]
            if check != 'ok':
                raise ValueError('向量库数据库完整性检查未通过')
            config = dict(db.execute('SELECT key,value FROM config'))
            dimension = int(config.get('dimension', 0))
            if not 0 < dimension <= 65536:
                raise ValueError('向量维度配置无效')
            issues = dict(missing_dam=0, missing_product=0, brand_mismatch=0, invalid_metadata=0)
            total = metadata_bad = vector_bad = 0
            accepted_brands = {code, brand['name'].upper(), *(a.upper() for a in brand.get('aliases', []))}
            for filename, dam_id, metadata_json, blob in db.execute('SELECT filename,dam_asset_id,metadata_json,vector FROM images'):
                total += 1
                values = array('f')
                if blob and len(blob) == dimension * 4:
                    values.frombytes(blob)
                if len(values) != dimension or not all(math.isfinite(v) for v in values) or not any(values):
                    vector_bad += 1
                bad = False
                if not str(dam_id or '').strip():
                    issues['missing_dam'] += 1; bad = True
                try:
                    meta = json.loads(metadata_json)
                    if not isinstance(meta, dict):
                        raise ValueError()
                    meta_brand = str(meta.get('brand_code') or meta.get('brand') or '').strip().upper()
                    if meta_brand not in accepted_brands:
                        issues['brand_mismatch'] += 1; bad = True
                    sku = str(meta.get('product_id') or '').strip().upper()
                    # Campaign/background assets need not have a product SKU.
                    product_asset = '_CMP_' not in filename.upper() and '_BG_' not in filename.upper()
                    if product_asset and (not sku or (known is not None and (code, sku) not in known)):
                        issues['missing_product'] += 1; bad = True
                except (ValueError, TypeError):
                    issues['invalid_metadata'] += 1; bad = True
                metadata_bad += int(bad)
            result.update(count=total, vectorOK=total > 0 and vector_bad == 0,
                          metadataIssues=metadata_bad, checks=issues,
                          vectorUpdated=config.get('vector_updated_at'),
                          metadataUpdated=config.get('metadata_updated_at'))
            history = root / 'library_status_history.json'
            if not result['vectorUpdated'] and not result['metadataUpdated'] and history.is_file():
                try:
                    record = json.loads(history.read_text('utf-8')).get(code, {})
                    if record.get('database') == database.name and record.get('sha256') == hashlib.sha256(database.read_bytes()).hexdigest():
                        result['metadataUpdated'] = record['verified_update_at']
                        result['timeSource'] = '历史核实记录'
                except (OSError, ValueError, KeyError, TypeError):
                    pass
            parts = []
            if not total:
                parts.append('向量库为空')
            if vector_bad:
                parts.append(f'{vector_bad} 张图片向量格式或数值异常')
            for key, label in [('missing_dam', '缺少 DAM ID'), ('missing_product', '缺少商品关联'),
                               ('brand_mismatch', '品牌信息缺失或不一致'), ('invalid_metadata', '元数据格式异常')]:
                if issues[key]:
                    parts.append(f'{issues[key]} 张{label}')
            result['state'] = 'warning' if parts else 'good'
            result['label'] = '存在异常' if parts else '检查正常'
            result['reason'] = '；'.join(parts) if parts else '当前向量记录和必要元数据检查通过。'
            result['reason'] += ' 未执行模型推理及 DAM 在线联通检查。'
            if known is None:
                result['reason'] += ' 商品目录无有效基准，仅检查货号字段。'
            if not result['vectorUpdated'] and not result['metadataUpdated']:
                result['reason'] += ' 历史库尚无可靠更新时间记录。'
    except (OSError, ValueError, TypeError, sqlite3.Error) as exc:
        result.update(state='warning', label='检查失败', reason=(str(exc) if isinstance(exc, ValueError)
                      else '无法读取当前品牌数据，请检查文件权限或数据库结构。'))
    return result


def library_status(root):
    root = Path(root).resolve()
    config = json.loads((root / 'brands.json').read_text('utf-8'))
    if config.get('version') != 1 or not isinstance(config.get('brands'), list):
        raise ValueError('品牌配置格式无效')
    return {'brands': [inspect_brand(root, brand) for brand in config['brands'] if not brand.get('disabled') and not brand.get('deleted')],
            'checked_at': datetime.now(timezone.utc).isoformat(),
            'scope': '数据库、向量记录及必要元数据检查；不代表在线模型与 DAM 服务联通状态'}
