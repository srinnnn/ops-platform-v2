// Both manifests are data. Updates always go through the fixed Portal page.
const versionPattern=/^(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){2}$/;
export function compareRelease(installed,remote,version){
  for(const row of [installed,remote]){
    if(!row||typeof row.version!=='string'||!versionPattern.test(row.version)||
       typeof row.source_sha256!=='string'||!/^[a-f0-9]{64}$/.test(row.source_sha256))return 'unknown';
  }
  if(installed.version!==version)return 'unknown';
  const current=installed.version.split('.').map(Number);
  for(const [i,n] of remote.version.split('.').map(Number).entries()){
    if(n!==current[i])return n>current[i]?'newer':'older';
  }
  return installed.source_sha256===remote.source_sha256?'current':'different';
}

if(typeof document!=='undefined'){
  const version=chrome.runtime.getManifest().version;
  const button=document.getElementById('check-version');
  const state=document.getElementById('release-state');
  document.getElementById('installed').textContent='当前版本 '+version;
  button.onclick=async()=>{
    button.disabled=true;
    state.textContent='正在核对版本…';
    let result='unknown';
    try{
      async function read(url){
        const response=await fetch(url,{redirect:'error',credentials:'omit',referrerPolicy:'no-referrer',
          cache:'no-store',signal:AbortSignal.timeout(8000)});
        if(response.url!==url || !response.ok || response.redirected)throw Error();
        const raw=await response.text();
        if(raw.length>1024)throw Error();
        return JSON.parse(raw);
      }
      const [local,remote]=await Promise.all([read(chrome.runtime.getURL('build.json')),
        read('https://rscsiyu-sit.baozun.com/review-extension.json')]);
      result=compareRelease(local,remote,version);
    }catch{}
    state.textContent={
      newer:'工作台有新版本。请先完成当前任务，再到工作台下载更新。',
      older:'工作台提供的版本较早，请保留当前版本。',
      current:'当前版本与工作台一致。',
      different:'版本号相同，安装包内容不同。请核实来源，暂勿替换。',
      unknown:'未能核实版本。已保留当前安装，请稍后重试。'
    }[result];
    button.disabled=false;
  };
}
