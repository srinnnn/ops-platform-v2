"""Restore pinned third-party assets from the original delivery; never download latest."""
import argparse,hashlib,json
from pathlib import Path

def main():
    parser=argparse.ArgumentParser();parser.add_argument('--originals',required=True);args=parser.parse_args()
    root=Path(__file__).resolve().parents[1];originals=Path(args.originals).resolve()
    entries=json.loads((root/'runtime-assets.json').read_text(encoding='utf-8'))['assets']
    for entry in entries:
        source=(originals/entry['source']).resolve();target=(root/entry['target']).resolve()
        if not source.is_relative_to(originals) or not target.is_relative_to(root/'tools'):raise ValueError('ASSET_PATH_OUT_OF_SCOPE')
        raw=source.read_bytes()
        if hashlib.sha256(raw).hexdigest()!=entry['sha256'] or len(raw)!=entry['size']:raise ValueError('ORIGINAL_ASSET_CHANGED: '+entry['target'])
        if target.exists():
            if hashlib.sha256(target.read_bytes()).hexdigest()!=entry['sha256']:raise ValueError('EXISTING_ASSET_CHANGED: '+entry['target'])
            continue
        target.parent.mkdir(parents=True,exist_ok=True);target.write_bytes(raw)
    print('RUNTIME_ASSETS_VERIFIED: '+str(len(entries)))
if __name__=='__main__':main()
