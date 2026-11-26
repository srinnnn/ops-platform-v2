chrome.action.onClicked.addListener(async()=>{
  const url=chrome.runtime.getURL('app.html');
  const tabs=await chrome.tabs.query({url});
  if(tabs.length)await chrome.tabs.update(tabs[0].id,{active:true});
  else await chrome.tabs.create({url});
});

let queue=Promise.resolve();
chrome.runtime.onMessage.addListener((message,sender,respond)=>{
  if(!['lock','unlock'].includes(message.type))return;
  queue=queue.catch(()=>{}).then(async()=>{
    let {reviewLock:lock}=await chrome.storage.session.get('reviewLock');
    if(lock){try{await chrome.tabs.get(lock.owner);}catch{lock=undefined;}}
    if(message.type==='lock'){
      if(lock)throw new Error('另一个工作台正在复核，请先完成该任务或关闭其标签页');
      lock={owner:sender.tab?.id,token:crypto.randomUUID()};
      await chrome.storage.session.set({reviewLock:lock});respond({token:lock.token});
    }else{
      if(lock?.token===message.token&&lock.owner===sender.tab?.id)await chrome.storage.session.remove('reviewLock');
      respond({ok:true});
    }
  }).catch(error=>respond({error:error.message}));return true;
});
