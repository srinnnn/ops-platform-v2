"""Exercise the emitted standard spec without building or installing a binary."""
from hashlib import sha256
import json
import os
from pathlib import Path
import runpy
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import build


class BuildLayoutTests(unittest.TestCase):
    def test_parent_standard_onedir_contains_components_and_original_theme(self):
        with tempfile.TemporaryDirectory() as temp:
            out=Path(temp);spec=build.parent_spec(out,out/'source',out/'components');calls=[]
            analysis=SimpleNamespace(pure=[],scripts=['original'],binaries=[],datas=[])
            def make_exe(*args,**kw):calls.append((args,kw));return object()
            def analyze(*args, **kwargs):
                self.assertIn('p4.tools.anf', kwargs['excludes'])
                self.assertNotIn('p4.tools.bape', kwargs['excludes'])
                return analysis
            with patch('PyInstaller.utils.hooks.collect_all',return_value=([],[],[])):
                exec(compile(spec.read_text(encoding='utf-8'),str(spec),'exec'),{'Analysis':analyze,'PYZ':lambda a:object(),
                    'EXE':make_exe,'COLLECT':lambda *a,**kw:calls.append((a,kw))})
            self.assertEqual(len(calls),2);self.assertTrue(calls[0][1]['exclude_binaries']);self.assertEqual(calls[1][1]['name'],'app')
            text=spec.read_text(encoding='utf-8')
            self.assertIn('p4-components',text);self.assertIn('assets',text);self.assertIn('backend/docs',text)
            self.assertIn('hookspath',text);self.assertIn('client_layout',text);self.assertNotIn('onefile',text)

    def test_standard_extension_remains_allowed_but_symlink_toc_is_rejected(self):
        with tempfile.TemporaryDirectory() as temp:
            out=Path(temp);spec=build.parent_spec(out,out/'source',out/'components')
            for kind in ('EXTENSION','SYMLINK'):
                analysis=SimpleNamespace(pure=[],scripts=[],binaries=[('_ssl.pyd','source',kind)],datas=[])
                scope={'Analysis':lambda *a,**kw:analysis,'PYZ':lambda a:object(),'EXE':lambda *a,**kw:object(),'COLLECT':lambda *a,**kw:None}
                with patch('PyInstaller.utils.hooks.collect_all',return_value=([],[],[])):
                    if kind=='EXTENSION':exec(compile(spec.read_text(encoding='utf-8'),str(spec),'exec'),scope)
                    else:
                        with self.assertRaisesRegex(RuntimeError,'普通文件'):exec(compile(spec.read_text(encoding='utf-8'),str(spec),'exec'),scope)

    def test_record_covers_raw_node_as_required_without_optional_overlap(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp);(root/'_internal').mkdir();(root/'agent.exe').write_bytes(b'thin');(root/'_internal/_ssl.pyd').write_bytes(b'extension')
            node=root/'_internal/playwright/driver/node.exe';node.parent.mkdir(parents=True);raw=b'synthetic-raw-node';node.write_bytes(raw)
            with patch('browser_control._NODE_SHA256',sha256(raw).hexdigest()),patch.object(build,'_NODE_BYTES',len(raw)):
                record=build.installation_record(root)
            self.assertEqual(set(record['files']),{'agent.exe','_internal/_ssl.pyd','_internal/playwright/driver/node.exe'})
            self.assertEqual(record['files']['_internal/_ssl.pyd'],{'size':9,'sha256':sha256(b'extension').hexdigest()})
            self.assertEqual(record['files']['_internal/playwright/driver/node.exe'],{'size':len(raw),'sha256':sha256(raw).hexdigest()})
            self.assertEqual(record['optional_files'],{})
            from client_layout import verify_layout
            verify_layout(root,record)

    def test_parent_analysis_rejects_framework_dll_and_unknown_p4_module(self):
        with tempfile.TemporaryDirectory() as temp:
            out=Path(temp);spec=build.parent_spec(out,out/'source',out/'components')
            for pure,binaries,rejected in [
                ([('p4.tools','namespace','PYMODULE'),('p4.tools.bape.client_collector.price_browser','source','PYMODULE')],[],False),
                ([('fastapi.routing','source','PYMODULE')],[],True),
                ([('p4.brand_engines','source','PYMODULE')],[],True),
                ([],[('pydantic_core/_pydantic_core.pyd','source','EXTENSION')],True),
            ]:
                analysis=SimpleNamespace(pure=pure,scripts=[],binaries=binaries,datas=[])
                scope={'Analysis':lambda *a,**kw:analysis,'PYZ':lambda a:object(),'EXE':lambda *a,**kw:object(),'COLLECT':lambda *a,**kw:None}
                with patch('PyInstaller.utils.hooks.collect_all',return_value=([],[],[])):
                    if rejected:
                        with self.assertRaisesRegex(RuntimeError,'parent contains'):exec(compile(spec.read_text(encoding='utf-8'),str(spec),'exec'),scope)
                    else:exec(compile(spec.read_text(encoding='utf-8'),str(spec),'exec'),scope)

    def run_node_hook(self,node):
        with patch.dict(os.environ,PYI_PLAYWRIGHT_NODE=str(node)),patch('PyInstaller.utils.hooks.collect_data_files',return_value=[]) as collect,patch('PyInstaller.utils.hooks.copy_metadata',return_value=[]):
            result=runpy.run_path(str(build.ROOT/'packaging/hooks/hook-playwright.sync_api.py'))
            self.assertIn('driver/node.exe',collect.call_args.kwargs['excludes'])
            return result

    def test_real_locked_raw_node_is_the_only_hook_input_and_is_not_recompressed(self):
        node=build.prepare_parent_node()
        self.assertEqual(node.name,'node.exe');self.assertEqual(node.stat().st_size,99_791_176)
        self.assertEqual(build.digest(node),'14c768f33959dd5678c37be4d8c31784f6821dedd3b7fe49831858d6d1345623')
        self.assertEqual(self.run_node_hook(node)['datas'],[(str(node),'playwright/driver')])

    def test_actual_wrong_node_size_hash_and_hardlink_are_rejected(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp);node=root/'driver/node.exe';node.parent.mkdir();node.write_bytes(b'wrong')
            fake=SimpleNamespace(__file__=str(root/'__init__.py'))
            with patch.dict(sys.modules,playwright=fake):
                with self.assertRaisesRegex(ValueError,'PARENT_BROWSER_RUNTIME_CHANGED'):build.prepare_parent_node()
                with self.assertRaisesRegex(RuntimeError,'verified browser runtime'):self.run_node_hook(node)
                with node.open('wb') as stream:stream.truncate(99_791_176)
                with self.assertRaisesRegex(ValueError,'PARENT_BROWSER_RUNTIME_CHANGED'):build.prepare_parent_node()
                with self.assertRaisesRegex(RuntimeError,'integrity mismatch'):self.run_node_hook(node)
                link=root/'linked.exe';os.link(node,link)
                with self.assertRaisesRegex(ValueError,'PARENT_BROWSER_RUNTIME_CHANGED'):build.prepare_parent_node()
                with self.assertRaisesRegex(RuntimeError,'verified browser runtime'):self.run_node_hook(node)

    def test_missing_raw_node_cannot_be_replaced_with_an_xz_file(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp);driver=root/'_internal/playwright/driver';driver.mkdir(parents=True)
            (root/'agent.exe').write_bytes(b'thin')
            for compressed in (False,True):
                if compressed:(driver/'node.exe.xz').write_bytes(b'not-a-raw-node')
                with self.assertRaisesRegex(ValueError,'PARENT_BROWSER_RUNTIME_CHANGED'):build.installation_record(root)


class TclResourceScopeTests(unittest.TestCase):
    # Actual Windows Tcl registry resolution is Chongqing -> Shanghai. UTC/GMT
    # file aliases must also retain their original Etc/* targets.
    retained={'Asia/Chongqing','Asia/Shanghai','UTC','GMT','Etc/UTC','Etc/GMT'}

    def filtered_data(self,rows):
        with tempfile.TemporaryDirectory() as temp:
            out=Path(temp);spec=build.parent_spec(out,out/'source',out/'components')
            analysis=SimpleNamespace(pure=[],scripts=[],binaries=[],datas=list(rows))
            scope={'Analysis':lambda *a,**kw:analysis,'PYZ':lambda a:object(),'EXE':lambda *a,**kw:object(),'COLLECT':lambda *a,**kw:None}
            with patch('PyInstaller.utils.hooks.collect_all',return_value=([],[],[])):
                exec(compile(spec.read_text(encoding='utf-8'),str(spec),'exec'),scope)
            return analysis.datas

    def test_parent_spec_filters_only_exact_tcl_timezone_scope(self):
        import tkinter
        library=Path(tkinter.Tcl().eval('info library'))
        zones=[p for p in (library/'tzdata').rglob('*') if p.is_file()]
        rows=[('_tcl_data/tzdata/'+p.relative_to(library/'tzdata').as_posix(),str(p),'DATA') for p in zones]
        tk_library=library.parent/'tk8.6'
        tk_rows=[('_tk_data/'+p.relative_to(tk_library).as_posix(),str(p),'DATA') for p in tk_library.rglob('*') if p.is_file()]
        protected=tk_rows+[('_tcl_data/encoding/cp936.enc','encoding','DATA'),
                   ('_tcl_data/msgs/zh_cn.msg','messages','DATA'),('_tcl_data/clock.tcl','clock','DATA'),
                   ('review-payloads/af/_tcl_data/tzdata/America/New_York','af','DATA'),
                   ('_tcl_data/tzdata-other/UTC','unrelated','DATA'),('tcl8/8.5/msgcat-1.6.1.tm','module','DATA')]
        kept=self.filtered_data(rows+protected)
        self.assertEqual({name.removeprefix('_tcl_data/tzdata/') for name,_,_ in kept if name.startswith('_tcl_data/tzdata/')},self.retained)
        for row in protected:self.assertIn(row,kept)
        # Windows separators are still the same exact parent scope.
        self.assertEqual(self.filtered_data([('_tcl_data\\tzdata\\America\\New_York','unused','DATA')]),[])
        self.assertGreater(len(zones),len(self.retained))
        with self.assertRaisesRegex(RuntimeError,'普通文件'):
            self.filtered_data([('_tcl_data/tzdata/America/New_York','source','SYMLINK')])

    def test_actual_trimmed_tcl_local_utc_shanghai_aliases_chinese_theme_and_after(self):
        import tkinter,shutil,subprocess
        library=Path(tkinter.Tcl().eval('info library'))
        # Use exactly what the emitted parent spec keeps, never change system Tcl.
        rows=[('_tcl_data/'+p.relative_to(library).as_posix(),str(p),'DATA') for p in library.rglob('*') if p.is_file()]
        kept=self.filtered_data(rows)
        with tempfile.TemporaryDirectory(prefix='ops-tcl-scope-',dir='D:/AI_DEV/artifacts/ops-platform-v2') as temp:
            destination=Path(temp)/'tcl8.6'
            for name,source,_ in kept:
                target=destination/Path(name).relative_to('_tcl_data');target.parent.mkdir(parents=True,exist_ok=True);shutil.copyfile(source,target)
            # PyInstaller also ships these unchanged sibling Tcl modules.
            shutil.copytree(library.parent/'tcl8',destination.parent/'tcl8')
            probe=r'''import json,os,sys,tkinter as tk
from tkinter import ttk
from pathlib import Path
from desktop_theme import window_body,heading,StatusSurface,version_label,FONT,PAGE
from native_buttons import NativeButtons,user32
format_args=('-format','%Y-%m-%d %H:%M:%S %Z %z')
instants=(0,662688000,678240000,1780000000)
zones=('',':localtime',':UTC',':GMT',':Asia/Shanghai')
def readings(t):
 return [[str(t.call('clock','format',stamp,*format_args,*(['-timezone',zone] if zone else []))) for stamp in instants] for zone in zones]
baseline_tcl=tk.Tcl();baseline=readings(baseline_tcl)
os.environ['TCL_LIBRARY']=sys.argv[1]
os.environ['TK_LIBRARY']=sys.argv[2]
r=tk.Tk();r.withdraw()
# Keep the same existing system DLL/package lookup (not part of this trim).
r.tk.call("set","auto_path",baseline_tcl.call("set","auto_path"))
try:
 assert Path(r.tk.eval('info library')).resolve()==Path(sys.argv[1]).resolve()
 assert Path(r.tk.eval('set tk_library')).resolve()==Path(sys.argv[2]).resolve()
 r.tk.eval("set ::zone_sources {}; rename source original_source; proc source {args} {set name [lindex $args end]; if {[string match */tzdata/* $name]} {lappend ::zone_sources $name}; uplevel 1 [list original_source {*}$args]}")
 actual=readings(r.tk)
 assert actual==baseline,(baseline,actual,r.tk.eval("::tcl::clock::GetSystemTimeZone"))
 assert Path(r.tk.eval('set ::tcl::clock::DataDir')).resolve()==Path(sys.argv[1]).resolve()/'tzdata'
 for zone in ('Asia/Chongqing','Asia/Shanghai','UTC','GMT','Etc/UTC','Etc/GMT'):
  r.tk.call('::tcl::clock::LoadTimeZoneFile',zone)
 for source in r.tk.splitlist(r.tk.eval('set ::zone_sources')):
  assert Path(source).resolve().is_relative_to(Path(sys.argv[1]).resolve()/'tzdata')
 text='中文连接状态与任务资料'
 raw=r.tk.call('encoding','convertto','cp936',text)
 assert r.tk.call('encoding','convertfrom','cp936',raw)==text
 r.tk.call('::msgcat::mclocale','zh_cn');r.tk.call('::msgcat::mcset','zh_cn','fixture',text)
 assert r.tk.call('::msgcat::mc','fixture')==text
 body=window_body(r,'员工客户端','原有中文界面');heading(body,'连接状态',text)
 state=tk.StringVar(master=r,value=text);status=StatusSurface(body,state);status.connected(True)
 version_label(body,'0.3.0')
 entry=ttk.Entry(body);entry.insert(0,text);assert entry.get()==text
 ttk.Combobox(body,values=('立即','定时')).set('定时')
 tk.Button(body,text='连接设备').pack()
 buttons=NativeButtons(body,[(label,lambda:None) for label in ('连接设备','断开连接','退出')],daylight=True,horizontal=True)
 buttons.set_enabled(True);assert len(buttons.handles)==3 and all(user32.IsWindowEnabled(h) for h in buttons.handles)
 r.update_idletasks()
 assert r.cget('background')==PAGE
 assert state.get()==text
 fired=[];r.after(10,lambda:(fired.append(True),r.quit()));r.after(1500,r.quit);r.mainloop()
 assert fired==[True]
 print(json.dumps({'readings':baseline,'retained':sorted(p.relative_to(Path(sys.argv[1])/'tzdata').as_posix() for p in (Path(sys.argv[1])/'tzdata').rglob('*') if p.is_file()),'tk':r.tk.call('package','provide','Tk'),'after':True,'theme':True,'chinese':True},ensure_ascii=False))
finally:r.destroy()
'''
            result=subprocess.run([sys.executable,'-X','utf8','-c',probe,str(destination),str(library.parent/'tk8.6')],cwd=build.ROOT,capture_output=True,text=True,encoding='utf-8',timeout=20)
            self.assertEqual(result.returncode,0,result.stdout+result.stderr)
            self.assertEqual(set(json.loads(result.stdout)['retained']),self.retained)
            print('实际裁后Tcl/Tk验证：'+result.stdout.strip())

if __name__=='__main__':unittest.main()
