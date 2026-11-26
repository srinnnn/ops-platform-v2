(() => {
 const key='dam-product-list-v1-'+(window.currentBrandCode||'ANTA'),el=id=>document.getElementById(id);
 const headers=['平台ID','货号','商品名称','图片','吊牌价','活动价','到手价','前N到手价','自定义字段1','自定义字段2','自定义字段3','平台链接'];
 const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 let records=[],busy=false;
 try{const saved=JSON.parse(localStorage.getItem(key));if(Array.isArray(saved?.records)&&saved.records.length<=200)records=saved.records;}catch{}
 function persist(){try{localStorage.setItem(key,JSON.stringify({records}));}catch{el('pl-status').textContent='当前清单未能保存在浏览器中，请及时下载。';}}
 function controls(){el('pl-generate').disabled=busy;el('pl-source').disabled=busy;el('pl-id-mode').disabled=busy;el('pl-download').disabled=busy||!records.length;el('pl-table').inert=busy;}
 function summary(){
  const ids=records.map(r=>String(r.values['平台ID']||'').trim()),empty=ids.filter(id=>!id).length;
  const nonempty=ids.filter(Boolean),duplicates=nonempty.length-new Set(nonempty).size;
  const unmatched=records.filter(r=>r.status!=='已匹配').length;
  el('pl-status').textContent=`${records.length} 个商品`+(empty?`；${empty} 行平台ID待补充，导入时空ID行会被跳过`:'')+(duplicates?`；有 ${duplicates} 个重复平台ID，请核对`:'')+(unmatched?`；${unmatched} 行未准确匹配大表，请检查信息`:'');
 }
 function render(){
  window.damDownloads.clear('pl-downloads');
  el('pl-table').innerHTML=records.length?`<table><thead><tr><th>序号</th>${headers.map(h=>`<th>${esc(h)}</th>`).join('')}<th>操作</th></tr></thead><tbody>${records.map((record,index)=>`<tr><td>${index+1}<small>${esc(record.status)}</small></td>${headers.map((field,column)=>{
   if(field==='平台链接')return '<td class="pl-blank">暂不填写</td>';
   const input=`<input aria-label="第${index+1}行${esc(field)}" data-row="${index}" data-field="${esc(field)}" value="${esc(record.values[field])}" ${column>=4&&column<=7?'inputmode="decimal"':''} maxlength="${field==='图片'?5000:1000}">`;
   const image = `/api/vector/image?brand=${encodeURIComponent(window.currentBrandCode||'ANTA')}&filename=${encodeURIComponent(record.filename)}`;
   return `<td class="${field==='图片'?'pl-image':field==='商品名称'?'pl-name':''}">${field==='图片'?`<img src="${esc(window.p2Path?.(image) ?? image)}" alt="第${index+1}张选图" loading="lazy">`:''}${input}</td>`;
  }).join('')}<td><button class="button" data-pl-remove="${index}" type="button">移除</button></td></tr>`).join('')}</tbody></table>`:'<p class="pl-empty">先在右侧选好图片，再点击“生成商品清单”。</p>';
  controls();summary();
 }
 el('pl-table').addEventListener('input',event=>{
  const input=event.target.closest('[data-row][data-field]');if(!input||busy)return;
  records[Number(input.dataset.row)].values[input.dataset.field]=input.value;
  window.damDownloads.clear('pl-downloads');persist();summary();
 });
 el('pl-table').addEventListener('click',event=>{const button=event.target.closest('[data-pl-remove]');if(!button||busy)return;records.splice(Number(button.dataset.plRemove),1);persist();render();});
 el('pl-generate').onclick=async()=>{
  if(busy)return;
  const images=el('pl-source').value==='wireframe'?window.damSelection.wireframe():window.damSelection.basket();
  if(!images.length){el('pl-status').textContent=el('pl-source').value==='wireframe'?'请先在线框中放入图片。':'请先在右侧选图框中加入图片。';return;}
  busy=true;controls();window.damDownloads.clear('pl-downloads');el('pl-status').textContent='正在从公司 DAM 获取图片网址并整理商品信息…';
  try{
   const result=await api('/api/product-list/preview',{images,platform_id_mode:el('pl-id-mode').value});records=result.records;persist();render();
   if(result.skipped_images)el('pl-status').textContent+=`；同货号的 ${result.skipped_images} 张重复选图已合并，保留首张`;
  }catch(error){el('pl-status').textContent=error.message;notify(error.message,true);}
  finally{busy=false;controls();}
 };
 el('pl-download').onclick=async()=>{
  if(busy||!records.length)return;busy=true;controls();el('pl-status').textContent='正在生成商品清单 Excel…';
  try{await window.damDownloads.prepare('/api/product-list/download',{records},'pl-downloads');summary();el('pl-status').textContent+='；Excel 已生成，请在下方下载';}
  catch(error){el('pl-status').textContent=error.message;notify(error.message,true);}
  finally{busy=false;controls();}
 };
 render();
})();
