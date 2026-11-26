import {defineConfig} from '../../frontend/node_modules/vite/dist/node/index.js';
import {fileURLToPath} from 'node:url';
import {resolve,dirname} from 'node:path';
import {dashboardFixture} from '../../frontend/src/dashboard/testData.js';
const root=dirname(fileURLToPath(import.meta.url));
const modules=resolve(root,'../../frontend/node_modules');
export default defineConfig({root,resolve:{alias:{react:resolve(modules,'react'),'react-dom':resolve(modules,'react-dom')}},server:{host:'127.0.0.1',port:19446,strictPort:true,fs:{allow:[resolve(root,'../..')]}},plugins:[{name:'synthetic-ui-only',configureServer(server){server.middlewares.use((req,res,next)=>{
 if(req.url?.startsWith('/api/core/v1/me')){res.setHeader('Content-Type','application/json');res.end(JSON.stringify({employee_id:'ui-lab',name:'合成演练',is_superadmin:false,status:'ACTIVE',revision:1}));return;}
 if(req.url?.startsWith('/api/core/v1/dashboard')){res.setHeader('Content-Type','application/json');res.end(JSON.stringify(dashboardFixture()));return;}
 next();
 });}}]});
