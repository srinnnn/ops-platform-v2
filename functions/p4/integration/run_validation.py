"""Reproduce the local test fixture without modifying or uploading ops-core."""
import argparse,io,os,shutil,subprocess,tarfile,tempfile
from pathlib import Path

CORE_SHA='8f1a9cd1be8bc1361550225107cba947893d3760'
def main():
    p=argparse.ArgumentParser()
    p.add_argument('--core',required=True)
    p.add_argument('--go',required=True)
    p.add_argument('--originals',required=True)
    p.add_argument('--deps',help='existing isolated tool dependencies (no installation)')
    p.add_argument('--junit',type=Path,help='write the test report to this path')
    p.add_argument('--real-extensions',action='store_true',help='also run the isolated Windows browser scenarios')
    args=p.parse_args()
    repo=Path(__file__).resolve().parents[2]
    env=dict(os.environ,GOTOOLCHAIN='local',GOFLAGS='-mod=readonly',OPS_CORE_TEST_MYSQL_CONFIG='',OPS_CORE_TEST_POSTGRESQL_CONFIG='')
    if args.deps:
        deps=Path(args.deps).resolve()
        if not deps.is_dir():raise SystemExit('EXISTING_DEPENDENCY_DIRECTORY_REQUIRED')
        env['PYTHONPATH']=str(deps)+os.pathsep+env.get('PYTHONPATH','')
    version=subprocess.check_output([args.go,'version'],env=env,text=True)
    if 'go1.27.3 windows/amd64' not in version:raise SystemExit('FIXED_GO_TOOLCHAIN_REQUIRED')
    with tempfile.TemporaryDirectory(prefix='p4-core-') as tmp:
        root=Path(tmp);core=root/'core';core.mkdir();data=root/'data';data.mkdir()
        raw=subprocess.check_output(['git','-C',args.core,'archive',CORE_SHA])
        with tarfile.open(fileobj=io.BytesIO(raw)) as t:t.extractall(core,filter='data')
        command=core/'cmd/p4-local-harness';command.mkdir()
        shutil.copy2(repo/'p4/integration/core-harness/main.go',command/'main.go')
        exe=root/'harness.exe'
        subprocess.run([args.go,'build','-o',str(exe),'./cmd/p4-local-harness'],cwd=core,env=env,check=True)
        originals=Path(args.originals).resolve()
        env.update(P4_CORE_HARNESS=str(exe),P4_ORIGINALS=str(originals))
        tests=['p4/tests']
        if args.real_extensions:
            tests.append('p4/integration/real_extensions/test_desktop.py')
        report=args.junit.resolve() if args.junit else repo/'p4/validation/integration.xml'
        subprocess.run([os.sys.executable,'-m','pytest','-q',*tests,'--junitxml='+str(report)],cwd=repo,env=env,check=True)
if __name__=='__main__':main()
