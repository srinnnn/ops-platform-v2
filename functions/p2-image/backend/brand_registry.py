"""Brand registration and isolated workbench runtimes behind one local page."""
from __future__ import annotations
import copy
import importlib.util
import json
import os
import sqlite3
from contextlib import closing
from pathlib import Path
import re
import sys
import tempfile
import threading
from urllib.parse import parse_qs, urlsplit
import uuid

def brand_code(value):
    code = str(value or '').strip().upper()
    if not re.fullmatch(r'[A-Z][A-Z0-9]{1,15}', code):
        raise ValueError('品牌编码须为 2 至 16 位英文字母或数字，并以字母开头')
    return code

def aliases(value):
    if isinstance(value, str):
        value = re.split(r'[\n,，;；]+', value)
    if not isinstance(value, list) or any(not isinstance(v,str) for v in value):
        raise ValueError('品牌别名格式无效')
    result = list(dict.fromkeys(v.strip() for v in value if v.strip()))
    if len(result)>30 or any(len(v)>80 for v in result):
        raise ValueError('品牌别名最多 30 个，每个不超过 80 字符')
    return result

def normalize_product(item, brand, explicit_code=''):
    """Validate explicit identity; infer the selected brand only when absent."""
    result = dict(item)
    name = re.sub(r'^\d+[:：]\s*','',str(item.get('brand','')).strip())
    accepted = {v.casefold() for v in [brand['code'],brand['name'],*brand['aliases']]}
    if name and name.casefold() not in accepted:
        raise ValueError(f'商品品牌“{name}”与当前品牌“{brand["name"]}”不一致，请切换品牌或添加品牌别名')
    if explicit_code and str(explicit_code).strip().upper()!=brand['code']:
        raise ValueError(f'商品品牌码与当前品牌 {brand["code"]} 不一致')
    # Names and aliases are display labels; product identity uses the fixed code.
    result['brand'] = brand['code']
    result['brand_code'] = brand['code']
    return result

class Registry:
    def __init__(self, data_root):
        self.root=Path(data_root).resolve()
        self.path=self.root/'brands.json'
        self.lock=threading.RLock()
        with self.lock:
            if not self.path.exists():
                self._save({'version':1,'brands':[]})
            self._read()

    def require_active(self):
        if not self.list():
            raise ValueError('没有启用的品牌，请先在数据目录的 brands.json 中登记品牌并配置账号授权')

    def _read(self):
        result=json.loads(self.path.read_text(encoding='utf-8'))
        if result.get('version')!=1 or not isinstance(result.get('brands'),list):
            raise ValueError('品牌配置格式无效')
        from dam_folder_settings import folder_id
        seen, pools = set(), set()
        for b in result['brands']:
            if brand_code(b['code'])!=b['code'] or b['code'] in seen:
                raise ValueError('品牌编码配置无效或重复')
            seen.add(b['code'])
            if not isinstance(b.get('folder_ids'),list):
                raise ValueError('图池配置必须为列表')
            for value in b['folder_ids']:
                if folder_id(value) != value or value in pools:
                    raise ValueError('图池编号必须是正整数且不能重复绑定')
                pools.add(value)
            directory = self.root/'brands'/b['code']/'data'
            if directory.resolve() != directory:
                raise ValueError('数据目录不能指向其他位置')
        return result

    def _save(self, data):
        self.root.mkdir(parents=True,exist_ok=True)
        temp=None
        try:
            with tempfile.NamedTemporaryFile(mode='w',encoding='utf-8',dir=self.root,
                                             prefix='.brands-',suffix='.tmp',delete=False) as f:
                temp=Path(f.name)
                json.dump(data,f,ensure_ascii=False,indent=2)
                f.flush(); os.fsync(f.fileno())
            os.replace(temp,self.path)
        finally:
            if temp and temp.exists(): temp.unlink()

    def list(self, include_inactive=False):
        with self.lock:
            records=self._read()['brands']
            return copy.deepcopy(records if include_inactive else [b for b in records if not b.get('disabled') and not b.get('deleted')])

    def has_data(self, code):
        record=next(b for b in self.list(True) if b['code']==code)
        if record['folder_ids']: return True
        folder=self.root/'brands'/code/'data'
        for file in folder.rglob('*'):
            if not file.is_file() or 'logs' in file.relative_to(folder).parts: continue
            if file.suffix=='.sqlite':
                try:
                    with closing(sqlite3.connect(file.resolve().as_uri()+'?mode=ro',uri=True,timeout=2)) as db:
                        tables=[r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'") if not r[0].startswith('sqlite_') and r[0]!='config']
                        for table in tables:
                            quoted=table.replace('"','""')
                            if db.execute(f'SELECT 1 FROM "{quoted}" LIMIT 1').fetchone(): return True
                except (OSError,sqlite3.Error): return True
            elif file.suffix in {'.log','.pyc'} or file.name.endswith(('-wal','-shm')): continue
            elif file.name=='active_vector_db.txt' and not file.read_text('utf-8').strip(): continue
            else: return True
        return False

    def management(self):
        active = {b['code'] for b in self.list()}
        return [{**b,'has_data':self.has_data(b['code']),'protected':active == {b['code']}} for b in self.list(True)]

    def edit(self, code, name, new_code, value):
        code=brand_code(code); new_code=brand_code(new_code)
        name=str(name or '').strip()
        if not name or len(name)>80: raise ValueError('品牌名称须为 1 至 80 个字符')
        with self.lock:
            data=self._read();record=next((b for b in data['brands'] if b['code']==code),None)
            if record is None or record.get('deleted') or record.get('disabled'): raise ValueError('请先恢复品牌再修改')
            if code!=new_code and self.has_data(code): raise ValueError('已有数据或图池关联，不能直接修改编码；可修改名称和别名')
            updated={**record,'name':name,'code':new_code,'aliases':aliases(value)}
            if name!=record['name'] and record['name'] not in updated['aliases']: updated['aliases'].append(record['name'])
            self._check_names({'brands':[b for b in data['brands'] if b['code']!=code]},updated)
            if code!=new_code and any(b['code']==new_code for b in data['brands']): raise ValueError('品牌编码已存在，请检查已停用或已删除品牌')
            old=self.root/'brands'/code;new=self.root/'brands'/new_code
            moved=False
            if code!=new_code:
                if new.resolve()!=new or new.exists(): raise ValueError('目标品牌目录已存在，不能覆盖')
                if old.exists(): os.replace(old,new);moved=True
                else: (new/'data').mkdir(parents=True)
            try:
                record.clear();record.update(updated);self._save(data)
            except BaseException:
                if moved: os.replace(new,old)
                raise
            return copy.deepcopy(updated)

    def set_lifecycle(self, code, action):
        code=brand_code(code)
        with self.lock:
            data=self._read();record=next((b for b in data['brands'] if b['code']==code),None)
            if record is None: raise ValueError('品牌不存在')
            if action in ('delete','disable') and not any(b['code']!=code for b in self.list()):
                raise ValueError('请先登记并启用另一个品牌，再停用或删除当前品牌')
            if action=='delete':
                if self.has_data(code): raise ValueError('品牌已有数据或图池关联，请使用停用，不能删除')
                record.update(disabled=True,deleted=True)
            elif action=='disable': record.update(disabled=True)
            elif action=='enable': record.update(disabled=False,deleted=False)
            else: raise ValueError('品牌操作无效')
            self._save(data)
            return copy.deepcopy(record)

    def get(self, code):
        selected=brand_code(code)
        for b in self.list():
            if b['code']==selected: return b
        raise ValueError('品牌不存在，请先在页面添加品牌')

    def data_dir(self, code):
        code=self.get(code)['code']
        return self.root/'brands'/code/'data'

    def _check_names(self, data, record):
        wanted={v.casefold() for v in [record['name'],record['code'],*record['aliases']]}
        for other in data['brands']:
            if other['code']!=record['code'] and wanted.intersection(v.casefold() for v in [other['name'],other['code'],*other['aliases']]):
                raise ValueError('品牌名称、编码或别名与已有品牌重复')

    def add(self, name, code, other_aliases=()):
        code=brand_code(code)
        name=str(name or '').strip()
        if not name or len(name)>80: raise ValueError('品牌名称须为 1 至 80 个字符')
        record={'code':code,'name':name,'aliases':aliases(list(other_aliases) if isinstance(other_aliases,tuple) else other_aliases),'folder_ids':[]}
        with self.lock:
            data=self._read()
            if any(b['code']==code for b in data['brands']): raise ValueError('品牌编码已存在')
            self._check_names(data,record)
            # No vector DB or default assets are copied from another brand.
            directory=self.root/'brands'/code/'data'
            if directory.resolve()!=directory or directory.exists():
                raise ValueError('该编码已有数据目录，请先核实归属，不能直接接入')
            directory.mkdir(parents=True)
            data['brands'].append(record)
            self._save(data)
        return copy.deepcopy(record)

    def update_aliases(self, code, value):
        code=self.get(code)['code']
        with self.lock:
            data=self._read()
            record=next(b for b in data['brands'] if b['code']==code)
            record['aliases']=aliases(value)
            self._check_names(data,record)
            self._save(data)
            return copy.deepcopy(record)

    def add_pool(self, code, value, control_module):
        import dam_folder_settings
        value=dam_folder_settings.folder_id(value)
        with self.lock:
            data=self._read()
            record=next((b for b in data['brands'] if b['code']==brand_code(code)),None)
            if record is None: raise ValueError('品牌不存在')
            if any(value in b['folder_ids'] for b in data['brands'] if b['code']!=record['code']):
                raise ValueError('该图池 ID 已绑定其他品牌，请使用当前品牌的独立图池')
            added=value not in record['folder_ids']
            # The global allowlist is not proof of which project owns a pool.
            # Use the result of the locked update, not a separate pre-read.
            result=dam_folder_settings.add(control_module,value)
            if added and not result['added']:
                raise ValueError('该图池已在全局配置中，请先由管理员核实归属并登记到对应品牌')
            if added:
                record['folder_ids'].append(value)
                self._save(data)
            return {'folder_ids':record['folder_ids'],'folder_id':value,'added':added}

class ScopedDam:
    def __init__(self,module,registry,code):
        self.module,self.registry,self.code=module,registry,code
    def __getattr__(self,name): return getattr(self.module,name)
    def load_config(self):
        config=self.module.load_config()
        # An ID must be allowed globally AND assigned to this brand.
        allowed={int(v) for v in config.get('allowed_folder_ids',[])}
        return {**config,'allowed_folder_ids':[v for v in self.registry.get(self.code)['folder_ids'] if v in allowed]}

class Gateway:
    def __init__(self, owner, source, registry):
        self.owner,self.source,self.registry=owner,Path(source),registry
        self.workers={}
        self.inflight={}
        self.lock=threading.RLock()

    def runtime(self,code):
        with self.lock:
            code=self.registry.get(code)['code']
            if code not in self.workers:
                name='_dam_brand_'+code+'_'+uuid.uuid4().hex
                spec=importlib.util.spec_from_file_location(name,self.source)
                module=importlib.util.module_from_spec(spec)
                module._BRAND_CONTEXT={'registry':self.registry,'code':code}
                sys.modules[name]=module
                try:
                    spec.loader.exec_module(module)
                    worker=module.Workspace(self.owner)
                except Exception:
                    sys.modules.pop(name,None)
                    raise
                self.workers[code]=(worker,name)
            return self.workers[code][0]

    def selected(self,handler):
        query=parse_qs(urlsplit(handler.path).query,keep_blank_values=True)
        if hasattr(handler.headers,'get_all') and len(handler.headers.get_all('X-Brand-Code',[]))>1:
            raise ValueError('品牌请求头重复')
        supplied=handler.headers.get('X-Brand-Code')
        if 'brand' in query and (len(query['brand'])!=1 or not query['brand'][0].strip()):
            raise ValueError('品牌参数无效，不能退回默认品牌')
        if supplied is not None and not supplied.strip():
            raise ValueError('品牌请求头不能为空')
        code=supplied or query.get('brand',[''])[0]
        if supplied and 'brand' in query and brand_code(supplied)!=brand_code(query['brand'][0]):
            raise ValueError('页面品牌与请求品牌不一致')
        ref=urlsplit(handler.headers.get('Referer',''))
        if not code and ref.netloc and ref.netloc==handler.headers.get('Host'):
            values=parse_qs(ref.query,keep_blank_values=True).get('brand',[])
            if len(values)==1:
                code=values[0]
        if not code:
            raise ValueError('缺少品牌，请从工作台打开对应品牌')
        return self.registry.get(code)['code']

    def dispatch(self,handler):
        path=urlsplit(handler.path).path
        if not path.startswith(('/api/','/dam/')): return False
        try:
            code=self.selected(handler)
            if path=='/api/brands/management' and handler.command=='GET':
                handler._json({'brands':self.registry.management()});return True
            if path=='/api/brands' and handler.command=='GET':
                records = self.registry.list()
                if hasattr(handler, 'allowed_brands'):
                    records = [b for b in records if b['code'] in handler.allowed_brands]
                handler._json({'brands':records,'token':self.owner.token})
                return True
            if path in ('/api/brands/add','/api/brands/settings','/api/brands/delete','/api/brands/disable','/api/brands/enable'):
                if handler.command!='POST': handler._error('需要 POST 请求',405); return True
                if not handler._authorized(): return True
                if not handler.headers.get('Content-Type','').startswith('application/json'):
                    raise ValueError('需要 JSON 请求')
                length=int(handler.headers.get('Content-Length',0))
                if not 0<length<=16384: raise ValueError('品牌配置请求大小无效')
                data=json.loads(handler.rfile.read(length))
                if not isinstance(data,dict): raise ValueError('请求体必须是 JSON 对象')
                if path.endswith('/add'):
                    result=self.registry.add(data.get('name'),data.get('code'),data.get('aliases',[]))
                else:
                    target=brand_code(data.get('original_code') or data.get('code'))
                    with self.lock:
                        if self.inflight.get(target,0): raise ValueError('该品牌正在响应请求，请稍后重试')
                        worker=self.workers.get(target)
                        if worker and any(getattr(worker[0],field,{}).get('state')=='running' for field in ('vector_job','catalog_job','auto_job','brand_job')):
                            raise ValueError('该品牌正在处理任务，请完成后再修改或停用')
                        if path.endswith('/settings'):
                            result=self.registry.edit(target,data.get('name') or self.registry.get(target)['name'],data.get('code'),data.get('aliases',[]))
                        else: result=self.registry.set_lifecycle(target,path.rsplit('/',1)[1])
                        if worker and (result['code']!=target or result.get('disabled')):
                            _,module_name=self.workers.pop(target)
                            sys.modules.pop(module_name,None)
                handler._json({'brand':result})
                return True
            origin=handler.headers.get('Origin')
            allowed_origins = {f'http://localhost:{self.owner.server_port}',
                               f'http://127.0.0.1:{self.owner.server_port}'}
            core = getattr(getattr(self.owner, 'access', None), 'core', None)
            if core:
                allowed_origins.add(core.public_origin)
            if self.owner.listen_host!='0.0.0.0' and origin and origin not in allowed_origins:
                handler._error('请求来源无效',403); return True
            length=int(handler.headers.get('Content-Length',0))
            if length<0 or length>150*1024*1024: raise ValueError('请求数据大小无效')
            with self.lock:
                target=self.runtime(code)
                self.inflight[code]=self.inflight.get(code,0)+1
            try:
                # Only the authenticated gateway listens. A workspace must
                # never expose its own HTTP port without the access checks.
                target.dispatch(handler)
            finally:
                with self.lock: self.inflight[code]-=1
            return True
        except Exception as exc:
            handler._error(str(exc),400)
            return True

    def close(self):
        for _,name in list(self.workers.values()):
            sys.modules.pop(name,None)
        self.workers.clear()
