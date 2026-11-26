"""Versioned full product snapshots and restartable incremental asset updates."""
from __future__ import annotations

import csv
import hashlib
import json
import os
import re
import shutil
import sqlite3
import uuid
from contextlib import contextmanager, closing
from datetime import datetime
from decimal import Decimal, InvalidOperation
from pathlib import Path
from urllib.parse import urlsplit

import numpy as np
import requests
from openpyxl import load_workbook
from PIL import Image

from dam_image_namer import make_name, optional_name_value
from dam_auto_matcher import color_name_bases
from dam_vector_store import (LocalImageTextEncoder, load_config, model_fingerprint,
                              normalized_vector, parse_filename, sha256, record_library_update)
from price_store import import_price_file

ALIASES = {
    'sku': ['SKU编码', '货号', 'SKU', '商品编码'],
    'name': ['商品名称', '标题', '商品名'],
    'brand': ['品牌', 'brand', 'Brand'], 'brand_code': ['品牌码'],
    'spu': ['SPU编码', '款号'], 'excel_product_id': ['产品ID'],
    'category': ['一级品类', '大类'], 'subcategory': ['二级品类', '品类', '副标题（品名）'],
    'color': ['主色', '货号名称', '颜色'], 'season': ['适用季节', '季节'],
    'audience': ['性别', '适用人群'], 'technology': ['核心技术', '科技'],
    'year': ['年份'], 'series': ['系列'], 'theme': ['主题', '活动主题'],
    'occasion': ['适用场合'], 'style': ['风格'], 'material': ['材质'],
    'list_price': ['吊牌价', '建议零售价'],
    'actual_price': ['实际售价', '实际价格', '当前售价', '销售价', '活动价'],
    'image_sources': ['商品主图', '图片网址', '图片地址', '图片路径', '商家主图'],
}
BRAND_CODES = {'安踏儿童': 'ANTA', '安踏': 'ANTA'}
PRODUCT_FIELDS = ['category', 'subcategory', 'color', 'season', 'audience', 'technology',
                  'year', 'series', 'theme', 'occasion', 'style', 'material', 'list_price']
_READY = set()


def text(value):
    return '' if value is None else str(value).strip()


def encoded(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True)


def now():
    return datetime.now().astimezone().isoformat(timespec='seconds')


@contextmanager
def connection(database: Path):
    database.parent.mkdir(parents=True, exist_ok=True)
    initialize = str(database.resolve()) not in _READY or not database.is_file()
    db = sqlite3.connect(database, timeout=30)
    db.row_factory = sqlite3.Row
    db.execute('PRAGMA foreign_keys=ON')
    if initialize:
        db.executescript('''
        CREATE TABLE IF NOT EXISTS versions (
            id TEXT PRIMARY KEY, source TEXT NOT NULL, file TEXT NOT NULL, digest TEXT NOT NULL,
            created TEXT NOT NULL, base_id TEXT NOT NULL, state TEXT NOT NULL,
            summary TEXT NOT NULL, error TEXT NOT NULL DEFAULT '');
        CREATE TABLE IF NOT EXISTS snapshot (
            version_id TEXT NOT NULL REFERENCES versions(id), brand TEXT NOT NULL,
            sku TEXT NOT NULL, data TEXT NOT NULL, kind TEXT NOT NULL, changes TEXT NOT NULL,
            PRIMARY KEY(version_id,brand,sku));
        CREATE TABLE IF NOT EXISTS products (
            brand TEXT NOT NULL, sku TEXT NOT NULL, data TEXT NOT NULL,
            present INTEGER NOT NULL, version_id TEXT NOT NULL,
            PRIMARY KEY(brand,sku));
        CREATE TABLE IF NOT EXISTS tasks (
            version_id TEXT NOT NULL, brand TEXT NOT NULL, sku TEXT NOT NULL,
            state TEXT NOT NULL, message TEXT NOT NULL DEFAULT '', attempts INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY(version_id,brand,sku));
        CREATE TABLE IF NOT EXISTS assets (
            hash TEXT PRIMARY KEY, dam_id TEXT NOT NULL DEFAULT '', path TEXT NOT NULL DEFAULT '',
            upload_state TEXT NOT NULL DEFAULT '', upload_error TEXT NOT NULL DEFAULT '');
        CREATE TABLE IF NOT EXISTS links (
            database_path TEXT NOT NULL, filename TEXT NOT NULL, hash TEXT NOT NULL,
            brand TEXT NOT NULL, sku TEXT NOT NULL, PRIMARY KEY(database_path,filename));
        CREATE TABLE IF NOT EXISTS source_assets (
            brand TEXT NOT NULL, sku TEXT NOT NULL, source TEXT NOT NULL,
            hash TEXT NOT NULL, PRIMARY KEY(brand,sku,source));
        CREATE TABLE IF NOT EXISTS steps (
            version_id TEXT NOT NULL, name TEXT NOT NULL, state TEXT NOT NULL,
            message TEXT NOT NULL DEFAULT '', PRIMARY KEY(version_id,name));
        CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY,value TEXT NOT NULL);
        ''')
        _READY.add(str(database.resolve()))
    try:
        yield db
    finally:
        db.close()


def latest_id(db):
    row = db.execute("SELECT value FROM settings WHERE key='active_version'").fetchone()
    return row[0] if row else ''


def read_snapshot(path: Path, brand=None):
    workbook = load_workbook(path, read_only=True, data_only=True)
    try:
        sheet = workbook['图片命名规则表'] if '图片命名规则表' in workbook.sheetnames else workbook.active
        values = sheet.iter_rows(values_only=True)
        headers = [text(v) for v in next(values, ())]
        if len([h for h in headers if h]) != len(set(h for h in headers if h)):
            raise ValueError('大表包含重复列名，请先整理表头')
        columns = {key: next((name for name in names if name in headers), '') for key, names in ALIASES.items()}
        if not all(columns[key] for key in ('sku', 'name')) or not (columns['brand'] or columns['brand_code'] or brand):
            raise ValueError('大表需要货号/SKU、标题/商品名称，以及品牌或品牌码列')
        products, errors, duplicates = {}, [], 0
        for line, cells in enumerate(values, 2):
            row = {h: text(v) for h, v in zip(headers, cells) if h}
            if not any(row.values()):
                continue
            item = {key: row.get(column, '') for key, column in columns.items() if column}
            item['brand'] = re.sub(r'^\d+[:：]\s*', '', item.get('brand', '') or item.get('brand_code', ''))
            item['brand_code'] = item.get('brand_code') or BRAND_CODES.get(item['brand']) or optional_name_value(item['brand'], 'brand_code')
            if brand:
                from brand_registry import normalize_product
                try:
                    item = normalize_product(item, brand, row.get(columns['brand_code'], ''))
                except ValueError as exc:
                    errors.append(f'第 {line} 行：{exc}')
                    continue
            item['sku'] = item.get('sku', '').upper()
            item['brand_code'] = item['brand_code'].upper()
            if not all(item.get(key) for key in ('sku', 'name', 'brand', 'brand_code')):
                errors.append(f'第 {line} 行缺少货号、商品名称或品牌')
                continue
            try:
                # Validate names before committing a snapshot that cannot be indexed.
                make_name({'brand_code': item['brand_code'], 'asset_family': 'PRD',
                           'product_id': item['sku'], 'sequence': '1'}, '.jpg')
                for field in ('list_price', 'actual_price'):
                    if item.get(field):
                        amount = Decimal(item[field].replace('¥', '').replace('￥', '').replace(',', '').replace('元', ''))
                        if not amount.is_finite() or amount < 0:
                            raise ValueError('价格必须为非负数字')
                        item[field] = str(amount.quantize(Decimal('.01')))
            except (ValueError, InvalidOperation) as exc:
                errors.append(f'第 {line} 行：{exc}')
                continue
            if 'image_sources' in item:
                item['image_sources'] = list(dict.fromkeys(s.strip() for s in re.split(r'[\n;；|]+', item['image_sources']) if s.strip()))
            key = (item['brand'], item['sku'])
            if key in products:
                if products[key] != item:
                    errors.append(f'第 {line} 行与同品牌货号 {item["sku"]} 的信息冲突')
                else:
                    duplicates += 1
            products[key] = item
        if errors:
            raise ValueError('；'.join(errors[:20]) + (f'（共 {len(errors)} 项）' if len(errors) > 20 else ''))
        if not products:
            raise ValueError('大表中没有有效商品')
        identities = [(p['brand_code'], p['sku']) for p in products.values()]
        if len(set(identities)) != len(identities):
            raise ValueError('不同品牌使用了相同品牌码和货号，请提供区分品牌的品牌码')
        return products, columns, duplicates
    finally:
        workbook.close()


def preview(database: Path, source: Path, original_name: str, brand=None):
    incoming, columns, duplicates = read_snapshot(source, brand=brand)
    with connection(database) as db:
        old = {(r['brand'], r['sku']): r for r in db.execute('SELECT * FROM products')}
        if brand:
            # Preserve identities from pre-brand-management snapshots without rewriting history.
            prior_by_sku = {sku: previous for (_, sku), previous in old.items()}
            adjusted = {}
            for (_, sku), item in incoming.items():
                if sku in prior_by_sku:
                    item['brand'] = prior_by_sku[sku]['brand']
                adjusted[(item['brand'], sku)] = item
            incoming = adjusted
        counts = dict(new=0, changed=0, price_changed=0, missing=0, reappeared=0, unchanged=0,
                      total=len(incoming), duplicates=duplicates)
        records = []
        for key, item in incoming.items():
            previous = old.get(key)
            prior = json.loads(previous['data']) if previous else {}
            # Missing optional columns preserve prior data; a present blank cell clears it.
            merged = {**prior, **item}
            changes = {f: {'old': prior.get(f, ''), 'new': merged.get(f, '')}
                       for f in merged if prior.get(f, '') != merged.get(f, '')}
            kind = 'new' if previous is None else 'reappeared' if not previous['present'] else 'changed' if changes else 'unchanged'
            counts[kind] += 1
            if previous and any(f in changes for f in ('actual_price', 'list_price')):
                counts['price_changed'] += 1
            records.append((*key, encoded(merged), kind, encoded(changes)))
        for key, previous in old.items():
            if key not in incoming and previous['present']:
                counts['missing'] += 1
                records.append((*key, previous['data'], 'missing', '{}'))
        version = uuid.uuid4().hex
        with db:
            db.execute('INSERT INTO versions VALUES (?,?,?,?,?,?,?,?,?)',
                       (version, original_name, str(source.resolve()), sha256(source), now(), latest_id(db),
                        'preview', encoded({**counts, 'columns': columns}), ''))
            db.executemany('INSERT INTO snapshot VALUES (?,?,?,?,?,?)', [(version, *r) for r in records])
    return detail(database, version)


def detail(database: Path, version: str, kind: str = '', page: int = 0):
    with connection(database) as db:
        row = db.execute('SELECT * FROM versions WHERE id=?', (version,)).fetchone()
        if row is None:
            raise ValueError('大表更新批次不存在')
        args = [version]
        where = 'version_id=?'
        if kind:
            where += ' AND kind=?'
            args.append(kind)
        else:
            where += " AND kind!='unchanged'"
        count = db.execute(f'SELECT count(*) FROM snapshot WHERE {where}', args).fetchone()[0]
        rows = db.execute(f'SELECT * FROM snapshot WHERE {where} ORDER BY kind,brand,sku LIMIT 50 OFFSET ?',
                          (*args, max(0, page) * 50)).fetchall()
        return {'version': dict(row) | {'summary': json.loads(row['summary'])}, 'total': count, 'page': max(0, page),
                'rows': [dict(r) | {'data': json.loads(r['data']), 'changes': json.loads(r['changes'])} for r in rows]}


def status(database: Path):
    with connection(database) as db:
        active = latest_id(db)
        versions = [dict(r) | {'summary': json.loads(r['summary'])} for r in db.execute(
            'SELECT * FROM versions ORDER BY rowid DESC LIMIT 20')]
        if active and not any(row['id'] == active for row in versions):
            row = db.execute('SELECT * FROM versions WHERE id=?', (active,)).fetchone()
            if row:
                versions.append(dict(row) | {'summary': json.loads(row['summary'])})
        tasks = [dict(r) for r in db.execute('SELECT state,count(*) AS count FROM tasks WHERE version_id=? GROUP BY state', (active,))]
        pending = [dict(r) for r in db.execute("SELECT * FROM tasks WHERE version_id=? AND state!='complete' ORDER BY CASE state WHEN 'failed' THEN 0 ELSE 1 END,sku LIMIT 50", (active,))]
        return {'active_id': active, 'versions': versions, 'tasks': tasks, 'pending': pending,
                'steps': [dict(r) for r in db.execute('SELECT * FROM steps WHERE version_id=?', (active,))],
                'products': db.execute('SELECT count(*) FROM products WHERE present=1').fetchone()[0]}


def confirm(database: Path, version: str):
    with connection(database) as db, db:
        db.execute('BEGIN IMMEDIATE')
        row = db.execute('SELECT * FROM versions WHERE id=?', (version,)).fetchone()
        if row is None:
            raise ValueError('大表更新批次不存在')
        if row['state'] != 'preview':
            if latest_id(db) != version:
                raise ValueError('该版本已不是当前大表，请勿重新确认历史版本')
            return {'confirmed': True, 'version_id': version, 'already_confirmed': True}
        if row['base_id'] != latest_id(db):
            raise ValueError('商品目录已更新，请重新导入大表生成最新差异预览')
        for item in db.execute('SELECT * FROM snapshot WHERE version_id=?', (version,)).fetchall():
            present = int(item['kind'] != 'missing')
            db.execute('INSERT INTO products VALUES (?,?,?,?,?) ON CONFLICT(brand,sku) DO UPDATE SET data=excluded.data,present=excluded.present,version_id=excluded.version_id',
                       (item['brand'], item['sku'], item['data'], present, version))
            if present:
                db.execute('INSERT INTO tasks VALUES (?,?,?,?,?,0)',
                           (version, item['brand'], item['sku'], 'pending', '等待扫描现有资产'))
        for name in ('prices', 'metadata', 'assets'):
            db.execute('INSERT INTO steps VALUES (?,?,?,?)', (version, name, 'pending', '等待执行'))
        db.execute("UPDATE versions SET state='confirmed' WHERE id=?", (version,))
        db.execute("INSERT INTO settings VALUES ('active_version',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", (version,))
    return {'confirmed': True, 'version_id': version}


def step(database, version, name, state, message=''):
    with connection(database) as db, db:
        db.execute('UPDATE steps SET state=?,message=? WHERE version_id=? AND name=?', (state, message, version, name))


def product_metadata(item, original=None):
    metadata = dict(original or {})
    metadata.update(brand_code=item['brand_code'], product_id=item['sku'], semantic_name=item['name'], product_name=item.get('subcategory') or item['name'],
                    catalog_brand=item['brand'], catalog_present=True,
                    semantic_description='；'.join(text(item.get(f)) for f in ('brand', 'name', 'technology') if item.get(f)))
    # Keep independently confirmed image attributes (type/view/tone/OCR).
    for field in PRODUCT_FIELDS:
        if field in item:
            metadata[field] = item[field]
    if 'season' in item:
        seasons = {'春': 'SPRING', '夏': 'SUMMER', '秋': 'AUTUMN', '冬': 'WINTER'}
        raw = item['season']
        metadata['season'] = list(seasons.values()) if '四季' in raw else [v for k, v in seasons.items() if k in raw]
        if raw and not metadata['season']:
            metadata['season'] = [part.strip().upper() for part in re.split(r'[,，;/、]+', raw) if part.strip()]
    if 'color' in item:
        codes = {'黑': 'BLACK', '白': 'WHITE', '灰': 'GREY', '蓝': 'BLUE', '红': 'RED', '绿': 'GREEN',
                 '黄': 'YELLOW', '粉': 'PINK', '紫': 'PURPLE', '橙': 'ORANGE', '棕': 'BROWN', '米': 'OFFWHITE'}
        bases = color_name_bases(item['color'])
        metadata['catalog_color'] = item['color']
        if bases:
            metadata['color'] = sorted({codes.get(base, base.upper()) for base in bases})
        elif not item['color']:
            metadata['color'] = []
        elif original and original.get('color'):
            metadata['color'] = original['color']
    if 'spu' in item:
        metadata['spu'] = item['spu']
        metadata['product_model'] = item['spu']
    if 'excel_product_id' in item:
        metadata['excel_product_id'] = item['excel_product_id']
    return metadata


def match_product(metadata, products):
    sku = text(metadata.get('product_id'))
    candidates = [p for (brand, code), p in products.items() if code == sku]
    explicit = metadata.get('catalog_brand')
    if explicit:
        candidates = [p for p in candidates if p['brand'] == explicit]
    else:
        candidates = [p for p in candidates if p['brand_code'].casefold() == text(metadata.get('brand_code')).casefold()]
    return candidates[0] if len(candidates) == 1 else None


def backup_index(index: Path, directory: Path, filename='vector_before.sqlite'):
    directory.mkdir(parents=True, exist_ok=True)
    destination = directory / filename
    if not destination.exists():
        temporary = destination.with_suffix('.tmp')
        with closing(sqlite3.connect(index)) as source, closing(sqlite3.connect(temporary)) as target:
            source.backup(target)
        os.replace(temporary, destination)


def allow_shared_ids(db):
    """One DAM asset can represent multiple SKU associations of identical bytes."""
    sql = db.execute("SELECT sql FROM sqlite_master WHERE type='table' AND name='images'").fetchone()[0]
    if re.search(r'dam_asset_id\s+TEXT\s+UNIQUE', sql, re.I):
        db.execute('CREATE TABLE images_catalog_new (filename TEXT PRIMARY KEY COLLATE NOCASE,dam_asset_id TEXT,sha256 TEXT NOT NULL,metadata_json TEXT NOT NULL,vector BLOB NOT NULL)')
        db.execute('INSERT INTO images_catalog_new SELECT * FROM images')
        db.execute('DROP TABLE images')
        db.execute('ALTER TABLE images_catalog_new RENAME TO images')
        db.execute('CREATE INDEX images_hash ON images(sha256)')


def sync_metadata(catalog: Path, index: Path):
    with connection(catalog) as db:
        records = list(db.execute('SELECT * FROM products'))
    products = {(r['brand'], r['sku']): json.loads(r['data']) | {'_present': bool(r['present'])} for r in records}
    by_sku = {}
    for key, product in products.items():
        by_sku.setdefault(key[1], {})[key] = product
    known_codes = {p['brand_code'] for p in products.values()}
    updates, links, assets = [], [], []
    with closing(sqlite3.connect(index, timeout=30)) as vectors:
        config = load_config(vectors)
        for filename, asset_id, digest, raw in vectors.execute('SELECT filename,dam_asset_id,sha256,metadata_json FROM images'):
            metadata = json.loads(raw)
            item = match_product(metadata, by_sku.get(text(metadata.get('product_id')), {}))
            if item:
                updated = product_metadata(item, metadata)
                updated['catalog_present'] = item['_present']
                if updated != metadata:
                    updates.append((encoded(updated), filename))
                links.append((str(index.resolve()), filename, digest, item['brand'], item['sku']))
            elif metadata.get('brand_code') in known_codes and metadata.get('product_id'):
                updated = {**metadata, 'catalog_present': False}
                if updated != metadata:
                    updates.append((encoded(updated), filename))
            assets.append((digest, text(asset_id), str(Path(config['image_dir_at_build']) / filename)))
        with vectors:
            vectors.executemany('UPDATE images SET metadata_json=? WHERE filename=?', updates)
            if updates:
                record_library_update(vectors)
    with connection(catalog) as db, db:
        db.executemany('INSERT INTO links VALUES (?,?,?,?,?) ON CONFLICT(database_path,filename) DO UPDATE SET hash=excluded.hash,brand=excluded.brand,sku=excluded.sku', links)
        db.executemany("INSERT INTO assets(hash,dam_id,path) VALUES (?,?,?) ON CONFLICT(hash) DO UPDATE SET dam_id=CASE WHEN assets.dam_id='' THEN excluded.dam_id ELSE assets.dam_id END,path=CASE WHEN assets.path='' THEN excluded.path ELSE assets.path END", assets)
    return len(updates)


def sync_prices(catalog, prices, version, directory):
    with connection(catalog) as db:
        rows = [json.loads(r[0]) for r in db.execute("SELECT data FROM snapshot WHERE version_id=? AND kind!='missing'", (version,))]
    rows = [r for r in rows if r.get('actual_price')]
    if not rows:
        return '大表未提供实际售价，保留现有价格库'
    directory.mkdir(parents=True, exist_ok=True)
    source = directory / 'prices.csv'
    with source.open('w', encoding='utf-8-sig', newline='') as handle:
        writer = csv.DictWriter(handle, fieldnames=['品牌', '货号', '标题', '吊牌价', '实际售价', '颜色', '款号'])
        writer.writeheader()
        writer.writerows({'品牌': r['brand_code'], '货号': r['sku'], '标题': r['name'], '吊牌价': r.get('list_price', ''),
                          '实际售价': r['actual_price'], '颜色': r.get('color', ''), '款号': r.get('spu', '')} for r in rows)
    result = import_price_file(prices, source, f'商品大表批次 {version[:8]}')
    return f"同步 {result['rows']} 个价格，变化 {result['changed']} 个"


def download_image(source: str, directory: Path):
    directory.mkdir(parents=True, exist_ok=True)
    target = directory / (hashlib.sha256(source.encode()).hexdigest() + '.image')
    if target.exists():
        return target
    temporary = target.with_suffix('.part')
    try:
        if urlsplit(source).scheme in ('http', 'https'):
            with requests.get(source, stream=True, timeout=(10, 30)) as response:
                response.raise_for_status()
                size = 0
                with temporary.open('wb') as handle:
                    for block in response.iter_content(1024 * 1024):
                        size += len(block)
                        if size > 50 * 1024 * 1024:
                            raise ValueError('商品图片超过 50 MB')
                        handle.write(block)
        else:
            path = Path(source)
            if not path.is_absolute() or not path.is_file():
                raise ValueError('图片地址不可用，请补充有效图片地址或通过命名工作台导入图片')
            if path.stat().st_size > 50 * 1024 * 1024:
                raise ValueError('商品图片超过 50 MB')
            shutil.copyfile(path, temporary)
        with Image.open(temporary) as image:
            image.verify()
        os.replace(temporary, target)
        return target
    finally:
        temporary.unlink(missing_ok=True)


def add_image(catalog: Path, index: Path, item, source: Path, metadata, encoder_factory):
    digest = sha256(source)
    with closing(sqlite3.connect(index, timeout=30)) as vectors:
        config = load_config(vectors)
        root = Path(config['image_dir_at_build'])
        if not root.is_dir():
            raise ValueError('当前向量库对应的图片目录不存在，请先修复目录')
        existing = vectors.execute('SELECT filename,dam_asset_id,vector,metadata_json FROM images WHERE sha256=?', (digest,)).fetchall()
        for filename, asset_id, vector, raw in existing:
            prior = json.loads(raw)
            if (prior.get('product_id') == item['sku'] and prior.get('brand_code') == item['brand_code']
                    and prior.get('catalog_brand', item['brand']) == item['brand']):
                return filename, digest
        if existing:
            vector = existing[0][2]
        else:
            vector = normalized_vector(encoder_factory(config).image(source)).tobytes()
        if len(np.frombuffer(vector, dtype=np.float32)) != int(config['dimension']):
            raise ValueError('新图片的向量维度与现有库不一致')
        with connection(catalog) as db:
            asset = db.execute('SELECT dam_id FROM assets WHERE hash=?', (digest,)).fetchone()
        dam_id = (asset[0] if asset else '') or next((r[1] for r in existing if r[1]), '')
        with Image.open(source) as image:
            extension = '.png' if image.format == 'PNG' else '.jpg'
            if image.format not in ('JPEG', 'PNG'):
                raise ValueError('商品主图仅支持 JPG 或 PNG')
        sequence = int(digest[:8], 16) % 9999 + 1
        for _ in range(9999):
            filename = make_name({'brand_code': item['brand_code'], 'asset_family': 'PRD',
                                  'product_id': item['sku'], 'sequence': str(sequence)}, extension)
            destination = root / filename
            if not destination.exists() and vectors.execute('SELECT 1 FROM images WHERE filename=?', (filename,)).fetchone() is None:
                shutil.copyfile(source, destination)
                break
            if destination.is_file() and sha256(destination) == digest and vectors.execute('SELECT 1 FROM images WHERE filename=?', (filename,)).fetchone() is None:
                break
            sequence = sequence % 9999 + 1
        else:
            raise ValueError('同一商品的图片序号已用完')
        with vectors:
            allow_shared_ids(vectors)
            vectors.execute('INSERT INTO images VALUES (?,?,?,?,?)',
                            (filename, dam_id or None, digest, encoded(product_metadata(item, metadata)), vector))
            record_library_update(vectors, vector=True)
            count = vectors.execute('SELECT count(*) FROM images').fetchone()[0]
            vectors.execute("UPDATE config SET value=? WHERE key='image_count'", (str(count),))
            if vectors.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ocr_meta'").fetchone():
                vectors.execute('DELETE FROM ocr_meta')
    with connection(catalog) as db, db:
        db.execute('INSERT INTO links VALUES (?,?,?,?,?) ON CONFLICT(database_path,filename) DO UPDATE SET hash=excluded.hash,brand=excluded.brand,sku=excluded.sku',
                   (str(index.resolve()), filename, digest, item['brand'], item['sku']))
        db.execute("INSERT INTO assets(hash,dam_id,path) VALUES (?,?,?) ON CONFLICT(hash) DO UPDATE SET dam_id=CASE WHEN assets.dam_id='' THEN excluded.dam_id ELSE assets.dam_id END,path=excluded.path", (digest, dam_id, str(destination)))
    return filename, digest


def set_task(catalog, version, brand, sku, state, message):
    with connection(catalog) as db, db:
        db.execute('UPDATE tasks SET state=?,message=? WHERE version_id=? AND brand=? AND sku=?',
                   (state, message, version, brand, sku))


def process(catalog: Path, index: Path | None, prices: Path, version: str, batch_root: Path,
            named_dirs=(), upload=None, progress=None, encoder_factory=None, retry_unknown=False,
            recheck_sources=False):
    """Run idempotent steps; unknown remote upload outcomes require explicit retry."""
    directory = batch_root / version
    with connection(catalog) as db:
        if latest_id(db) != version:
            raise ValueError('仅能执行当前已确认的大表版本')
        rows = list(db.execute("SELECT * FROM snapshot WHERE version_id=? AND kind!='missing'", (version,)))
        previous_id = db.execute('SELECT base_id FROM versions WHERE id=?', (version,)).fetchone()[0]
        previous = {(r['brand'], r['sku']): json.loads(r['data']) for r in db.execute('SELECT * FROM snapshot WHERE version_id=?', (previous_id,))}
    if prices.is_file():
        backup_index(prices, directory, 'prices_before.sqlite')
    try:
        step(catalog, version, 'prices', 'running')
        step(catalog, version, 'prices', 'complete', sync_prices(catalog, prices, version, directory))
    except Exception as exc:
        step(catalog, version, 'prices', 'failed', str(exc))
    if index is None or not index.is_file():
        message = '商品目录与价格已独立处理；请先建立或选择图片向量库，再继续增量处理'
        for name in ('metadata', 'assets'):
            step(catalog, version, name, 'needs_attention', message)
        with connection(catalog) as db, db:
            db.execute("UPDATE versions SET state='needs_attention',error=? WHERE id=?", (message, version))
        return status(catalog)
    backup_index(index, directory)
    for name, action in [('metadata', lambda: f'更新 {sync_metadata(catalog, index)} 条检索元数据')]:
        try:
            step(catalog, version, name, 'running')
            result = action()
            step(catalog, version, name, 'complete', result)
        except Exception as exc:
            step(catalog, version, name, 'failed', str(exc))
    cache = {}
    def encoder(config):
        if encoder_factory:
            return encoder_factory(config)
        if 'encoder' not in cache:
            model = Path(config['model_path_at_build'])
            if model_fingerprint(model) != config['model_fingerprint']:
                raise ValueError('本地模型与现有向量库不一致，不能追加向量')
            cache['encoder'] = LocalImageTextEncoder(model)
        return cache['encoder']
    # Only already named/confirmed local images are scanned; raw files are never guessed.
    named = {}
    for root in named_dirs:
        if not root.is_dir():
            continue
        for path in root.iterdir():
            if path.suffix.lower() not in ('.jpg', '.jpeg', '.png'):
                continue
            try:
                metadata = parse_filename(path.name)
            except ValueError:
                continue
            named.setdefault((text(metadata.get('brand_code')), text(metadata.get('product_id'))), []).append((path, metadata))
    step(catalog, version, 'assets', 'running')
    with closing(sqlite3.connect(index)) as vectors:
        pending_hashes = {row[0] for row in vectors.execute("SELECT DISTINCT sha256 FROM images WHERE dam_asset_id IS NULL OR dam_asset_id=''")}
    for position, row in enumerate(rows, 1):
        item = json.loads(row['data'])
        key = (row['brand'], row['sku'])
        if progress:
            progress(position - 1, len(rows), f'处理 {item["sku"]}')
        try:
            with connection(catalog) as db, db:
                db.execute('UPDATE tasks SET attempts=attempts+1 WHERE version_id=? AND brand=? AND sku=?', (version, *key))
                linked = db.execute('SELECT hash,filename FROM links WHERE database_path=? AND brand=? AND sku=?', (str(index.resolve()), *key)).fetchall()
            sources = item.get('image_sources', [])
            prior_sources = previous.get(key, {}).get('image_sources', [])
            # Baseline and unchanged sources reuse current images; changed sources are rechecked.
            fetch_sources = sources if recheck_sources or not linked or (previous_id and sources != prior_sources) else []
            current_digests = set()
            for source in fetch_sources:
                path = download_image(source, directory / 'downloads')
                filename, digest = add_image(catalog, index, item, path, {}, encoder)
                current_digests.add(digest)
                with connection(catalog) as db, db:
                    db.execute('INSERT INTO source_assets VALUES (?,?,?,?) ON CONFLICT(brand,sku,source) DO UPDATE SET hash=excluded.hash', (*key, source, digest))
            if not fetch_sources:
                linked_hashes = {r['hash'] for r in linked}
                for path, metadata in named.get((item['brand_code'], item['sku']), []):
                    if sha256(path) not in linked_hashes:
                        add_image(catalog, index, item, path, metadata, encoder)
            if current_digests and previous_id and (sources != prior_sources or recheck_sources):
                with closing(sqlite3.connect(index, timeout=30)) as vectors, vectors:
                    for filename, digest, raw in vectors.execute('SELECT filename,sha256,metadata_json FROM images').fetchall():
                        metadata = json.loads(raw)
                        if metadata.get('product_id') == item['sku'] and metadata.get('catalog_brand') == item['brand']:
                            current = digest in current_digests
                            if metadata.get('catalog_image_current') != current:
                                metadata['catalog_image_current'] = current
                                vectors.execute('UPDATE images SET metadata_json=? WHERE filename=?', (encoded(metadata), filename))
                                record_library_update(vectors)
            with connection(catalog) as db:
                linked = db.execute('SELECT hash,filename FROM links WHERE database_path=? AND brand=? AND sku=?', (str(index.resolve()), *key)).fetchall()
            if len(linked) > 1:
                placeholders = ','.join('?' for _ in linked)
                with closing(sqlite3.connect(index)) as vectors:
                    current_hashes = {digest for digest, raw in vectors.execute(
                        f'SELECT sha256,metadata_json FROM images WHERE filename IN ({placeholders})',
                        [r['filename'] for r in linked]) if json.loads(raw).get('catalog_image_current') is not False}
                linked = [row for row in linked if row['hash'] in current_hashes]
            if not linked:
                set_task(catalog, version, *key, 'waiting_image', '待补图：请补充主图地址，或在命名工作台完成图片关联与命名')
                continue
            waiting = False
            for asset_row in linked:
                digest = asset_row[0]
                with connection(catalog) as db:
                    asset = db.execute('SELECT * FROM assets WHERE hash=?', (digest,)).fetchone()
                if asset is None:
                    raise ValueError('图片资产记录缺失，请重新扫描')
                dam_id = asset['dam_id']
                if not dam_id and upload:
                    if asset['upload_state'] in ('uploading', 'unknown') and not retry_unknown:
                        raise ValueError('上次上传结果不明确，请先在 DAM 核对；确认未上传后勾选“重试结果不明确的上传”')
                    upload_path = Path(asset['path'])
                    if not upload_path.is_file() or sha256(upload_path) != digest:
                        raise ValueError('本地图片已丢失或被修改，请核对后重新导入图片')
                    with connection(catalog) as db, db:
                        db.execute("UPDATE assets SET upload_state='uploading',upload_error='' WHERE hash=?", (digest,))
                    try:
                        dam_id = text(upload(upload_path))
                        if not dam_id:
                            raise ValueError('DAM 未返回素材 ID')
                    except Exception as exc:
                        with connection(catalog) as db, db:
                            db.execute("UPDATE assets SET upload_state='unknown',upload_error=? WHERE hash=?", (str(exc), digest))
                        raise
                    # Persist the remote ID before touching the vector DB, so a retry only backfills.
                    with connection(catalog) as db, db:
                        db.execute("UPDATE assets SET dam_id=?,upload_state='complete',upload_error='' WHERE hash=?", (dam_id, digest))
                if dam_id:
                    if digest in pending_hashes or fetch_sources or named.get((item['brand_code'], item['sku'])):
                        with closing(sqlite3.connect(index, timeout=30)) as vectors, vectors:
                            allow_shared_ids(vectors)
                            changed = vectors.execute('UPDATE images SET dam_asset_id=? WHERE sha256=? AND (dam_asset_id IS NULL OR dam_asset_id=\'\')', (dam_id, digest)).rowcount
                            if changed:
                                record_library_update(vectors)
                        pending_hashes.discard(digest)
                else:
                    waiting = True
            set_task(catalog, version, *key, 'waiting_upload' if waiting else 'complete',
                     '向量已就绪，待选择 DAM 图池并上传' if waiting else '图片、向量及 DAM ID 已关联')
        except Exception as exc:
            set_task(catalog, version, *key, 'failed', str(exc))
    if progress:
        progress(len(rows), len(rows), '增量处理结束')
    with connection(catalog) as db, db:
        pending = db.execute("SELECT count(*) FROM tasks WHERE version_id=? AND state!='complete'", (version,)).fetchone()[0]
        failed_steps = db.execute("SELECT count(*) FROM steps WHERE version_id=? AND name!='assets' AND state!='complete'", (version,)).fetchone()[0]
        state = 'complete' if not pending and not failed_steps else 'needs_attention'
        db.execute('UPDATE versions SET state=?,error=? WHERE id=?', (state, '' if state == 'complete' else '存在待处理项目，请查看清单', version))
    step(catalog, version, 'assets', 'complete' if not pending else 'needs_attention', f'待处理商品 {pending} 个')
    return status(catalog)
