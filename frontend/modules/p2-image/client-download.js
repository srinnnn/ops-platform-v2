(() => {
  const active = new Map();
  function clear(id) {
    for (const url of active.get(id) || []) URL.revokeObjectURL(url);
    active.delete(id);
    const panel=document.getElementById(id);
    if(panel){panel.replaceChildren();panel.hidden=true;}
  }
  async function prepare(path,payload,id) {
    clear(id);
    const result=await api(path,payload);
    const files=result.files.map(file=>{
      const raw=atob(file.content),bytes=new Uint8Array(raw.length);
      for(let i=0;i<raw.length;i++)bytes[i]=raw.charCodeAt(i);
      return {...file,blob:new Blob([bytes],{type:file.type})};
    });
    const panel=document.getElementById(id),urls=[];
    const heading=document.createElement('strong');heading.textContent=files.length===1?'Excel 已生成，请下载到你的电脑':'文件已生成，请分别下载到你的电脑';panel.append(heading);
    const actions=document.createElement('div');actions.className='client-download-actions';panel.append(actions);
    for(const file of files){
      const link=document.createElement('a'),url=URL.createObjectURL(file.blob);urls.push(url);
      link.href=url;link.download=result.folder+'_'+file.name;link.className='button';
      link.dataset.downloadName=file.name;
      link.textContent=file.name.endsWith('.png')?'下载 PNG 图片':'下载 Excel 表格';
      actions.append(link);
    }
    active.set(id,urls);
    const status=document.createElement('p');status.setAttribute('role','status');panel.append(status);
    if(window.isSecureContext && typeof window.showDirectoryPicker==='function'){
      const choose=document.createElement('button');choose.type='button';choose.className='button primary';choose.textContent=files.length===1?'选择我的文件夹，保存 Excel':'选择我的文件夹，保存两份文件';actions.prepend(choose);
      choose.onclick=async()=>{
        choose.disabled=true;
        try{
          const directory=await window.showDirectoryPicker({mode:'readwrite',id:'dam-exports',startIn:'downloads'});
          const folder=await directory.getDirectoryHandle(result.folder,{create:true});
          for(const file of files){
            const handle=await folder.getFileHandle(file.name,{create:true});
            const stream=await handle.createWritable();
            try{await stream.write(file.blob);await stream.close();}catch(error){await stream.abort().catch(()=>{});throw error;}
          }
          status.textContent='已保存到你选择的文件夹 / '+result.folder;
        }catch(error){status.textContent=error.name==='AbortError'?'已取消选择文件夹，仍可使用单独下载。':'保存未完成：'+error.message+'。可以使用上方单独下载按钮。';}
        finally{choose.disabled=false;}
      };
    }
    const hint=document.createElement('p');hint.className='client-download-hint';
    hint.textContent='保存位置由你这台电脑的浏览器决定。如需每次选择文件夹，请在浏览器「设置 → 下载」中开启「下载前询问保存位置」，或右键下载按钮选择「链接另存为」。文件直接下载，无需解压。';
    panel.append(hint);panel.hidden=false;
  }
  window.damDownloads={clear,prepare};
  window.addEventListener('beforeunload',()=>{for(const id of active.keys())clear(id);});
})();
