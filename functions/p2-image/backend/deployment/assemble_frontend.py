"""Assemble a checked-out ops-portal frontend without network or credentials."""
import argparse
import hashlib
import json
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]


class AssetReferences(HTMLParser):
    def __init__(self):
        super().__init__()
        self.assets = set()

    def handle_starttag(self, tag, attrs):
        if tag not in {'script','link'}: return
        values = dict(attrs)
        value = values.get('src') if tag == 'script' else values.get('href')
        if not value: return
        url = urlsplit(value)
        if not url.scheme and not url.netloc and Path(url.path).suffix in {'.js','.css'}:
            self.assets.add(url.path.lstrip('/'))


def verify(destination):
    destination = Path(destination).resolve()
    manifest = json.loads((destination / 'FRONTEND_MANIFEST.json').read_text('utf-8'))
    if not isinstance(manifest,dict) or not manifest: raise ValueError('Invalid frontend manifest')
    for name, digest in manifest.items():
        if not isinstance(name,str) or '/' in name or '\\' in name or name in {'.','..'}:
            raise ValueError('Invalid frontend filename')
        path = destination / name
        if path.is_symlink() or hashlib.sha256(path.read_bytes()).hexdigest() != digest:
            raise ValueError('Frontend integrity mismatch: ' + name)
    return manifest


def assemble(source, destination=None):
    source = Path(source).resolve()
    destination = Path(destination or ROOT / 'image_naming_ui' / 'dist').resolve()
    required = {'index.html', 'login.html', 'app.js', 'brands.js', 'auth-ui.js',
                'admin.js', 'library-status.html'}
    missing = sorted(name for name in required if not (source / name).is_file())
    if missing:
        raise ValueError('Incomplete portal frontend: ' + ', '.join(missing))
    for html in source.glob('*.html'):
        parser = AssetReferences()
        parser.feed(html.read_text('utf-8'))
        for asset in parser.assets:
            if Path(asset).name != asset or not (source / asset).is_file():
                raise ValueError('Missing/invalid static asset: ' + asset)
    files = sorted(p for p in source.iterdir() if p.is_file() and p.suffix in {'.html', '.css', '.js'})
    for path in files:
        if path.is_symlink(): raise ValueError('Frontend symlinks are not allowed')
    # Validate everything before touching destination. Never delete user directories.
    destination.mkdir(parents=True, exist_ok=True)
    manifest = {}
    for path in files:
        data = path.read_bytes()
        (destination / path.name).write_bytes(data)
        manifest[path.name] = hashlib.sha256(data).hexdigest()
    (destination / 'FRONTEND_MANIFEST.json').write_text(
        json.dumps(manifest, indent=2) + '\n', encoding='utf-8')
    return manifest


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--frontend', required=True, help='ops-portal/frontend path')
    args = parser.parse_args()
    result = assemble(args.frontend)
    print(f'Assembled {len(result)} files into image_naming_ui/dist')
