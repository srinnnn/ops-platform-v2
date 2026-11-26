if(new URLSearchParams(location.search).get('embedded')==='1')document.body.classList.add('embedded-review');
document.querySelector('[data-coupon]')?.addEventListener('click',()=>{location.href='coupon/dashboard.html';});
const current=new URL(location.href),requested=current.searchParams.get('task');
const task=['2','4'].includes(requested)?requested:['1','3'].includes(requested)?'4':'2';
if(requested!==task){current.searchParams.set('task',task);history.replaceState(null,'',current);}
for(const b of document.querySelectorAll('nav [data-task]')){
  b.classList.toggle('active',b.dataset.task===task);
  if(b.dataset.task===task)b.setAttribute('aria-current','page');else b.removeAttribute('aria-current');
  b.addEventListener('click',()=>{location.href=`app.html?task=${b.dataset.task}`;});
}
try{
  if(task==='4')await import('./backend-app.js?v=issue-handling-20261026');
  else await import('./task-app.js?v=issue-handling-20261026');
  const {initReviewTools}=await import('./review-tools.js?v=issue-handling-20261026');
  initReviewTools(task);
}catch(error){
  document.querySelector('h1').textContent='工作台加载失败';
  document.querySelector('.intro p').textContent='请刷新页面重试：'+error.message;
}

if(new URLSearchParams(location.search).get("embedded")==="1")await import("./listing-child.js?v=listing-20261026");
