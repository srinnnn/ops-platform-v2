"""Snapshot business data and model separately; never copy image caches or credentials."""
import argparse
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import tempfile
import zipfile

def main():
    ap=argparse.ArgumentParser(); ap.add_argument('--source',default=r'D:\dam'); ap.add_argument('--output',required=True)
    args=ap.parse_args(); source=Path(args.source).resolve(); data=source/'image_naming_ui/data'
    model=source/'models/chinese-clip-vit-base-patch16'
    if not (data/'active_vector_db.txt').is_file() or not (model/'pytorch_model.bin').is_file(): raise ValueError('Missing active vector database or model')
    output=Path(args.output).resolve(); output.parent.mkdir(parents=True,exist_ok=True)
    entries=[]
    for name in ['active_vector_db.txt','brands.json','huopan_config.json','product_prices.sqlite','product_catalog.sqlite']:
        p=data/name
        if p.is_file(): entries.append((p,'runtime/'+name))
    for directory in ['vector_indexes','brands','catalog_imports','price_imports']:
        for p in (data/directory).rglob('*'):
            if p.is_file() and p.suffix in {'.sqlite','.db','.xlsx','.json','.txt'} and not p.name.endswith('.local.json'):
                entries.append((p,'runtime/'+p.relative_to(data).as_posix()))
    for p in source.glob('*.xlsx'): entries.append((p,'runtime/source/'+p.name))
    for p in model.iterdir():
        if p.is_file() and p.suffix in {'.json','.txt','.bin','.safetensors'}: entries.append((p,'models/'+model.name+'/'+p.name))
    manifest=[]
    staging=output.with_suffix('.partial.zip')
    with tempfile.TemporaryDirectory(dir=output.parent) as temp, zipfile.ZipFile(staging,'w',zipfile.ZIP_DEFLATED) as archive:
        for index,(p,name) in enumerate(entries):
            if p.is_symlink(): raise ValueError('Symlink not allowed')
            if p.suffix in {'.sqlite','.db'}:
                target=Path(temp)/str(index)
                with closing(sqlite3.connect(p.as_uri()+'?mode=ro',uri=True)) as original, closing(sqlite3.connect(target)) as copied:
                    original.backup(copied)
                    if '/vector_indexes/' in name:
                        copied.execute("UPDATE config SET value=? WHERE key='model_path_at_build'",('/models/chinese-clip-vit-base-patch16',))
                    copied.commit()
                archive.write(target,name)
            elif p.name=='huopan_config.json':
                config=json.loads(p.read_text('utf-8'))
                for board in config.get('boards',[]):
                    basename=board.get('file','').replace('\\','/').split('/')[-1]
                    if not (source/basename).is_file(): raise ValueError('Board workbook missing: '+basename)
                    board['file']='/data/source/'+basename
                archive.writestr(name,json.dumps(config,ensure_ascii=False,indent=2))
            else: archive.write(p,name,compress_type=zipfile.ZIP_STORED if p.suffix in {'.bin','.safetensors'} else zipfile.ZIP_DEFLATED)
            manifest.append(name)
        archive.writestr('DATA_MANIFEST.json',json.dumps(manifest,ensure_ascii=False,indent=2))
    staging.replace(output)
    print(f'Created {output}; files={len(manifest)}; no DAM credentials or image files')
if __name__=='__main__': main()
