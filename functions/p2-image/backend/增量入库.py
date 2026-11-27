"""
增量入库脚本 - 将新命名的图片追加到现有向量库
使用方法：在工作台跑完视觉分析和命名复制后，运行此脚本
"""
import sys, sqlite3, json, shutil, hashlib, os, csv
sys.path.insert(0, r'D:\dam\image_naming_ui')
from pathlib import Path
from PIL import Image
from dam_vector_store import LocalImageTextEncoder, load_config, parse_filename

# === 配置（一般不用改） ===
VECTOR_DIR = Path(r'D:\dam\image_naming_ui\data\vector_indexes')
DATA_DIR = Path(r'D:\dam\image_naming_ui\data')
MODEL_DIR = Path(r'D:\dam\models\chinese-clip-vit-base-patch16')
EXTENSIONS = {'.jpg', '.jpeg', '.png'}


def sha256(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def latest_db():
    """找最新的向量库"""
    dbs = sorted(VECTOR_DIR.glob('images_*.sqlite'), key=lambda p: p.stat().st_mtime, reverse=True)
    return dbs[0] if dbs else None


def latest_named_dir():
    """找最新的命名图片目录"""
    dirs = [d for d in DATA_DIR.glob('named_images_*') if d.is_dir()]
    dirs.sort(key=lambda d: d.stat().st_mtime, reverse=True)
    return dirs[0] if dirs else None


def main():
    db = latest_db()
    new_dir = latest_named_dir()

    if not db:
        print('错误：找不到向量库')
        input('按回车退出...')
        return
    if not new_dir:
        print('错误：找不到命名图片目录')
        input('按回车退出...')
        return

    print(f'向量库: {db.name}')
    print(f'新命名目录: {new_dir.name}')

    # 确认
    answer = input('确认增量入库？(y/n): ').strip().lower()
    if answer != 'y':
        print('已取消')
        return

    # 找老图目录（向量库对应的图片目录，从config读）
    conn = sqlite3.connect(db)
    config = load_config(conn)
    old_dir = Path(config.get('image_dir_at_build', ''))
    if not old_dir.is_dir():
        # 如果config里的目录不存在，找最新的老目录（排除最新的）
        dirs = [d for d in DATA_DIR.glob('named_images_*') if d.is_dir() and d != new_dir]
        dirs.sort(key=lambda d: d.stat().st_mtime, reverse=True)
        old_dir = dirs[0] if dirs else new_dir
    print(f'老图目录: {old_dir.name}')

    # 读metadata
    metadata_file = new_dir / 'naming_preview.csv'
    extras_by_name = {}
    if metadata_file.is_file():
        with open(metadata_file, 'r', encoding='utf-8-sig', newline='') as f:
            reader = csv.DictReader(f)
            for row in reader:
                fname = row.get('proposed_filename', '').strip()
                if fname:
                    extras_by_name[fname.casefold()] = {k: v for k, v in row.items()
                                                          if k not in ('source_path', 'proposed_filename',
                                                                       'embedding_text', 'semantic_status',
                                                                       'status', 'error') and v}

    # 扫描新目录
    paths = sorted((p for p in new_dir.iterdir() if p.is_file() and p.suffix.lower() in EXTENSIONS),
                   key=lambda p: p.name.casefold())
    items = []
    bad = []
    for path in paths:
        try:
            with Image.open(path) as pic:
                pic.verify()
            metadata = parse_filename(path.name)
            metadata.update(extras_by_name.get(path.name.casefold(), {}))
            items.append((path, metadata))
        except Exception as e:
            bad.append((path.name, str(e)))

    print(f'\n新目录文件: {len(paths)}, 有效: {len(items)}, 损坏: {len(bad)}')
    for name, err in bad:
        print(f'  跳过: {name} - {err}')

    # 查现有库
    existing_filenames = set(r[0] for r in conn.execute('SELECT filename FROM images'))
    print(f'现有库: {len(existing_filenames)} 张')

    new_items = [(p, m) for p, m in items if p.name not in existing_filenames]
    print(f'需要新增: {len(new_items)} 张')

    if not new_items:
        print('没有新图需要入库')
        conn.close()
        input('按回车退出...')
        return

    # 备份
    backup = db.with_suffix('.sqlite.bak_manual')
    shutil.copy2(db, backup)
    print(f'已备份到: {backup.name}')

    # 编码并插入
    encoder = LocalImageTextEncoder(MODEL_DIR)
    dimension = int(config['dimension'])
    failed = []
    for i, (path, meta) in enumerate(new_items, 1):
        try:
            vector = encoder.image(path)
            if len(vector) != dimension:
                raise ValueError('维度不一致')
            conn.execute(
                "INSERT INTO images VALUES (?, ?, ?, ?, ?)",
                (path.name, None, sha256(path),
                 json.dumps(meta, ensure_ascii=False), vector.tobytes())
            )
            if i % 20 == 0 or i == len(new_items):
                conn.commit()
                print(f'[{i}/{len(new_items)}] 已插入')
        except Exception as e:
            failed.append((path.name, str(e)))
            print(f'[{i}/{len(new_items)}] 失败 {path.name}: {e}')

    # 更新count
    new_count = conn.execute('SELECT COUNT(*) FROM images').fetchone()[0]
    conn.execute("UPDATE config SET value=? WHERE key='image_count'", (str(new_count),))
    conn.commit()
    print(f'\n入库完成: 总数 {new_count}, 失败 {len(failed)}')

    # 复制到老图目录
    copied = 0
    for path, _ in new_items:
        if path.name in [f[0] for f in failed]:
            continue
        dst = old_dir / path.name
        if not dst.exists():
            shutil.copy2(path, dst)
            copied += 1
    print(f'已复制 {copied} 张到 {old_dir.name}')

    conn.close()
    print('\n=== 增量入库完成 ===')
    input('按回车退出...')


if __name__ == '__main__':
    main()
