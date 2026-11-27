"""Build a clean code archive from this actual Python/static project."""
import ast
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
import zipfile

ROOT=Path(__file__).resolve().parents[1]
def main():
    assert (ROOT/'image_naming_ui/server.py').is_file()
    assert (ROOT/'requirements.txt').is_file()
    packages=[p for p in ROOT.rglob('package.json') if not {'node_modules','.git'} & set(p.parts)]
    for package in packages:
        if json.loads(package.read_text('utf-8')).get('scripts',{}).get('build'):
            subprocess.run(['npm.cmd' if sys.platform=='win32' else 'npm','run','build'],cwd=package.parent,check=True)
    allowed_roots={'image_naming_ui','dam_control_center','brand_profiles','deployment'}
    allowed_suffix={'.py','.html','.css','.js','.mjs','.json','.example','.txt','.md','.sh','.cmd','.sql','.yaml','.yml'}
    denied_dirs={'.git','node_modules','__pycache__','.pytest_cache','data','models','logs','tests','code_backups'}
    files=[]
    for p in sorted(ROOT.rglob('*')):
        rel=p.relative_to(ROOT)
        if p.is_symlink(): raise ValueError(f'Symlink not allowed: {rel}')
        if not p.is_file() or denied_dirs & set(rel.parts): continue
        n=p.name.lower()
        if n.startswith(('.env','test_','validate_')) or n.endswith(('.local.json','.pem','.key','.pfx','.p12')): continue
        if len(rel.parts)>1 and rel.parts[0] not in allowed_roots: continue
        if p.suffix.lower() not in allowed_suffix and n not in {'.dockerignore','.gitignore','dockerfile'}: continue
        if n in {'launch.py','product_list_export.mjs','批量下载商品主图.py','增量入库.py'}: continue
        content=p.read_bytes()
        if p.suffix=='.json' or n.endswith('.json.example'):
            def check_secrets(value):
                if isinstance(value,dict):
                    for key,item in value.items():
                        if re.search(r'(^|_)(secret|password|token|api_key|key_id|private_key)($|_)',key.lower()) and isinstance(item,str) and item.strip() and not item.startswith(('REPLACE','YOUR_','<')):
                            raise ValueError(f'Credential field in {rel}; archive cancelled')
                        check_secrets(item)
                elif isinstance(value,list):
                    for item in value: check_secrets(item)
            check_secrets(json.loads(content))
        if p.suffix=='.py': ast.parse(content,filename=str(rel))
        if re.search(rb'-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY|LTAI[A-Za-z0-9]{12,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}',content):
            raise ValueError(f'Possible secret: {rel}; archive cancelled')
        files.append((rel.as_posix(),content))
    output=Path(sys.argv[1]).resolve() if len(sys.argv)>1 else ROOT/'deploy.zip'
    output.parent.mkdir(parents=True,exist_ok=True)
    manifest={name:hashlib.sha256(content).hexdigest() for name,content in files}
    with zipfile.ZipFile(output,'w',zipfile.ZIP_DEFLATED) as archive:
        for name,content in files: archive.writestr(name,content)
        archive.writestr('DEPLOY_MANIFEST.json',json.dumps(manifest,indent=2))
    print(f'Python + static frontend; files={len(files)}; package={output}')
if __name__=='__main__': main()
