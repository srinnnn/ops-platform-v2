import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {readAccountPage} from '../extension/rituals-account.mjs';

const page='https://store.weixin.qq.com/shop/setting/home';
const id='wx'+'0123456789abcdef', other='wx'+'e'.repeat(16), name='示例小店';
const shop=['微信小店ID',id], title=['店铺名称',name];
const success={data:{shop:[{id,name}]}};

// The extension can be tested separately from the Portal checkout.
const require=createRequire(new URL('../../frontend/package.json',import.meta.url));
let jsdom;
try { jsdom=require.resolve('jsdom'); }
catch(error) { if(error.code!=='MODULE_NOT_FOUND') throw error; }
const JSDOM=jsdom&&require(jsdom).JSDOM;

function minimalWindow(url){
  class Element {
    constructor(tag){this.tagName=tag.toUpperCase();}
    style={display:'block',visibility:'visible',opacity:'1'};
    children=[];
    textContent='';
    append(node){this.children.push(node);node.parentElement=this;}
    get cells(){return this.children;}
    nodeType=1;
    get childNodes(){return [{nodeType:3,textContent:this.textContent},...this.children];}
    get childElementCount(){return this.children.length;}
    getRootNode(){return this.parentElement?.getRootNode()??this;}
    attachShadow(){this.shadowRoot=new Element('#shadow-root');this.shadowRoot.host=this;return this.shadowRoot;}
    querySelectorAll(selector){
      return this.children.flatMap(node=>[
        ...(selector==='*'||node.tagName===selector.toUpperCase()?[node]:[]),...node.querySelectorAll(selector)
      ]);
    }
  }
  const document=new Element('#document');
  document.createElement=tag=>new Element(tag);
  document.body=new Element('body');
  document.append(document.body);
  document.readyState='complete';
  return {document,location:new URL(url),HTMLElement:Element,getComputedStyle:node=>node.style,close(){}};
}

function displayed(node,opacity=true){
  for(let el=node;el;el=el.parentElement||el.getRootNode().host){
    if(el.style.display==='none'||el.style.visibility==='hidden'||opacity&&el.style.opacity==='0')return false;
  }
  return true;
}

async function inspect(rows,{url=page,shadow=false,message='',hiddenMessage=false,hideHost=false,button=false,emphasis='',hiddenPart=false}={}){
  const window=JSDOM?new JSDOM('',{url,pretendToBeVisual:true}).window:minimalWindow(url);
  const {document,location,HTMLElement,getComputedStyle}=window;
  const forbidden=[];
  const forbid=()=>{forbidden.push('读取登录信息、请求网络或操作页面');throw Error('forbidden');};
  function add(parent,tag,text=''){
    const node=document.createElement(tag);
    node.textContent=text;
    parent.append(node);
    return node;
  }
  try{
    Object.defineProperty(document,'cookie',{get:forbid,set:forbid});
    for(const key of ['localStorage','sessionStorage','XMLHttpRequest'])Object.defineProperty(window,key,{get:forbid});
    HTMLElement.prototype.click=HTMLElement.prototype.focus=window.fetch=window.focus=forbid;
    // No layout engine here. Hidden elements still have text, and a rendered
    // table can sit below the fold in an inactive tab.
    HTMLElement.prototype.checkVisibility=function(){return displayed(this);};
    HTMLElement.prototype.getClientRects=function(){
      return displayed(this,false)?[{top:2000,width:240,height:32}]:[];
    };
    Object.defineProperty(HTMLElement.prototype,'innerText',{get(){
      if(!this.children.length)return this.textContent;
      return [...this.children].filter(el=>displayed(el,false)).map(el=>el.innerText).join('\n');
    }});
    let root=document.body;
    if(shadow){
      const host=add(root,'account-panel');
      if(hideHost)host.style.display='none';
      root=add(host.attachShadow({mode:'open'}),'account-detail').attachShadow({mode:'open'});
    }
    if(message){
      const notice=add(root,'div',message);
      notice.style.display=hiddenMessage?'none':'block';
      if(emphasis)add(notice,'strong',emphasis).style.opacity=hiddenPart?'0':'1';
      if(button)add(notice,'button','关闭');
    }
    const tbody=add(add(root,'table'),'tbody');
    for(const [label,value,style={}] of rows){
      const row=add(tbody,'tr');
      const key=add(row,'td'),cell=add(row,'td');
      if(style.plain){
        key.textContent=label;
        cell.textContent=value;
      }else{
        Object.assign(add(key,'span',label).style,style.labelText);
        Object.assign(add(cell,'span',value).style,style.text);
      }
      add(add(row,'td'),'a','复制');
      Object.assign(row.style,style.row);
      Object.assign(key.style,style.key);
      Object.assign(cell.style,style.value);
    }
    if(document.readyState!=='complete')await new Promise(resolve=>window.addEventListener('load',resolve,{once:true}));
    const result=await runInNewContext('('+readAccountPage.toString()+')()',{
      window,document,location,HTMLElement,getComputedStyle,URL,fetch:forbid
    });
    assert.deepEqual(forbidden,[]);
    assert.equal(location.href,url);
    return structuredClone(result);
  }finally{window.close();}
}

async function unconfirmed(rows,options){
  const result=await inspect(rows,options);
  assert.deepEqual(result,result?.pending?{pending:true}:{error:'SHOP'},JSON.stringify(rows));
}

test('只返回可见的微信小店ID和店铺名称，忽略复制链接、同格式账号及隐藏提示',async()=>{
  const rows=[['开放平台账号',other],title,['商户号','1234567'],shop];
  assert.deepEqual(await inspect(rows,{message:'操作频繁',hiddenMessage:true}),success);
  const hidden=['微信小店ID',other,{row:{display:'none'}}];
  assert.deepEqual(await inspect([[...shop,{plain:true}],hidden,title],{shadow:true}),success);
});

test('缺少精确标签、字段未齐、账号被掩码或格式不合法时不得返回店铺',async()=>{
  for(const label of ['开放平台账号','商户号','原微信小店ID','微信小店ID说明','微信小店'])
    await unconfirmed([[label,id],title]);
  for(const value of ['',other.toUpperCase(),'wx'+other.slice(2).toUpperCase(),id.slice(0,-1),id+'0',id.slice(0,-1)+'g','wx****cdef',id+' 复制',id+' '+other])
    await unconfirmed([['微信小店ID',value],title]);
  await unconfirmed([shop]);
  await unconfirmed([shop,['店铺名称','']]);
});

test('重复的身份行即使值相同也不能择一采信',async()=>{
  for(const extra of [shop,['微信小店ID',other],title,['店铺名称','另一家店']])
    assert.deepEqual(await inspect([shop,title,extra]),{error:'SHOP'});
});

test('隐藏行、标签、值和不可见的外层组件都不能证明店铺身份',async()=>{
  for(const style of [{row:{display:'none'}},{key:{visibility:'hidden'}},{value:{opacity:'0'}},
    {labelText:{opacity:'0'}},{text:{opacity:'0'}}]){
    await unconfirmed([[...shop,style],title]);
    await unconfirmed([shop,[...title,style]]);
  }
  await unconfirmed([shop,title],{shadow:true,hideHost:true});
});

test('账号页以外的相似页面即使有同一张表也不可采信',async()=>{
  for(const url of [page+'/other',page.replace('/setting/home','/goods/list'),page.replace('store.','other.')]){
    const result=await inspect([shop,title],{url});
    assert.deepEqual(result,{error:result?.error==='LOGIN'?'LOGIN':'SHOP'});
  }
});

test('同一条提示的可见强调文字连续读取，忽略隐藏的内容',async()=>{
  for(const [message,emphasis,error] of [['请先','登录','LOGIN'],['无','权限','ACCESS'],['操作','频繁','LIMIT']]){
    const sample={message,emphasis,button:true,shadow:true};
    assert.deepEqual(await inspect([shop,title],sample),{error});
    assert.deepEqual(await inspect([shop,title],{...sample,hiddenPart:true}),success);
  }
});

test('页面加载时等待，登录、拒绝及频控提示优先于残留的账号表格',async()=>{
  assert.deepEqual(await inspect([]),{pending:true});
  for(const [message,error] of [['扫码登录','LOGIN'],['无权限','ACCESS'],['操作频繁','LIMIT']])
    for(const button of [false,true]){
      assert.deepEqual(await inspect([shop,title],{message,shadow:true,button}),{error});
      assert.deepEqual(await inspect([shop,title],{message,shadow:true,button,hiddenMessage:true}),success);
    }
});
