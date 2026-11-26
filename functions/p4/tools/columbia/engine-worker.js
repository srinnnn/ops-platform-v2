import {loadPyodide} from './vendor/pyodide/pyodide.mjs';

let initialized;
async function initialize(){
  const py=await loadPyodide({indexURL:new URL('./vendor/pyodide/',import.meta.url).href});
  const response=await fetch(new URL('./python_bundle.zip',import.meta.url));
  if(!response.ok)throw new Error('本地复核引擎缺失');
  py.unpackArchive(new Uint8Array(await response.arrayBuffer()),'zip',{extractDir:'/app'});
  py.runPython("import sys; sys.path.insert(0, '/app'); from bridge import run_browser_request");
  return py;
}
let queue=Promise.resolve();
self.onmessage=({data})=>{
  queue=queue.catch(()=>{}).then(async()=>{
    try{
      initialized??=initialize();const py=await initialized;
      const request={...data.request,files:{}};
      py.FS.mkdirTree('/work/current');
      for(const file of data.files||[]){
        const path='/work/current/'+file.role+'.xlsx';
        py.FS.writeFile(path,new Uint8Array(file.bytes));request.files[file.role]=path;
      }
      py.globals.set('browser_request',JSON.stringify(request));
      const response=JSON.parse(await py.runPythonAsync('run_browser_request(browser_request)'));
      self.postMessage({id:data.id,...response});
    }catch(error){self.postMessage({id:data.id,error:String(error.message||error)});}
  });
};
