"""Read indexed images from company DAM only, without a local image library."""
from contextlib import closing
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import io
import sqlite3
from urllib.parse import urlsplit

import requests
from PIL import Image

MAX_IMAGE_BYTES = 24 * 1024 * 1024


def load_dam_images(database, names, resolve_urls):
    names = list(dict.fromkeys(names))
    if not names:
        return {}
    if not database or not callable(resolve_urls):
        raise ValueError('DAM 图片读取服务不可用，请检查公司 DAM 连接')
    if any(not name or Path(name).name != name for name in names):
        raise ValueError('图片文件名无效')
    with closing(sqlite3.connect(f'file:{Path(database).resolve().as_posix()}?mode=ro', uri=True)) as db:
        assets = dict(db.execute('SELECT filename,dam_asset_id FROM images WHERE filename IN (' + ','.join('?' for _ in names) + ')', names))
    if any(name not in assets for name in names):
        raise ValueError('图片不在当前品牌向量库中，请重新检索选图')
    missing = [name for name in names if not assets[name]]
    if missing:
        raise ValueError(f'{len(missing)} 张图片尚未关联公司 DAM 资产：{missing[0]}')
    ids = sorted({str(assets[name]) for name in names})
    try:
        urls = resolve_urls(ids)
    except Exception as exc:
        raise ValueError('获取公司 DAM 图片链接失败，请检查 DAM 登录状态与网络') from exc

    def download(asset):
        url = urls.get(asset, '')
        if not isinstance(url, str) or urlsplit(url).scheme not in {'http', 'https'} or not urlsplit(url).netloc:
            raise ValueError(f'DAM 未返回可用图片链接，资产ID：{asset}')
        try:
            # URLs come exclusively from the authenticated DAM response, never browser input.
            with requests.get(url, stream=True, timeout=(8, 35)) as response:
                response.raise_for_status()
                if int(response.headers.get('Content-Length') or 0) > MAX_IMAGE_BYTES:
                    raise ValueError('DAM 图片超过 24 MB，请使用适当尺寸的图片')
                parts = []; size = 0
                for part in response.iter_content(65536):
                    size += len(part)
                    if size > MAX_IMAGE_BYTES:
                        raise ValueError('DAM 图片超过 24 MB，请使用适当尺寸的图片')
                    parts.append(part)
            body = b''.join(parts)
            with Image.open(io.BytesIO(body)) as picture:
                picture.verify()
            return body
        except (requests.RequestException, OSError, Image.DecompressionBombError) as exc:
            raise ValueError(f'公司 DAM 图片读取失败，资产ID：{asset}，请重试并检查 DAM 权限') from exc

    with ThreadPoolExecutor(max_workers=min(4, len(ids))) as pool:
        bodies = dict(zip(ids, pool.map(download, ids)))
    return {name: bodies[str(assets[name])] for name in names}


def require_images(names, image_loader):
    if not names:
        return {}
    if not callable(image_loader):
        raise ValueError('请通过工作台从公司 DAM 获取图片后导出')
    return image_loader(names)
