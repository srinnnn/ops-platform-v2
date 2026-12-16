// Close only the known QianNiu message panel; never activate its message links.
export async function dismissNotifications(page){
  for(const frame of page.frames()){
    const buttons=frame.locator('[class*="notify_container"] [class*="notify_headRight"] .next-icon-close_blod');
    for(let i=0;i<await buttons.count();i++){
      const button=buttons.nth(i);
      if(await button.isVisible())await button.click({timeout:3000});
    }
  }
}
export async function clickListEntry(page,element,{modifiers=0}={}){
  await dismissNotifications(page);
  await element.scrollIntoViewIfNeeded();
  try{await element.click({timeout:10000,modifiers});}
  catch(e){
    // Notifications can arrive between the visibility check and the click.
    if(/notify_.*intercepts pointer events/s.test(e.message)){
      await dismissNotifications(page);
      try{await element.click({timeout:5000,modifiers});return;}catch{}
      throw Error('千牛重要消息遮挡了“编辑商品”，关闭消息后可继续重试；本件尚未读取价格');
    }
    throw e;
  }
}
export function collectionError(message){
  if(/next-table-lock-(right|left).*intercepts pointer events/s.test(message))return '千牛表格固定操作列遮挡了原按钮，本件尚未读取价格，可继续重试。';
  if(/notify_.*intercepts pointer events/s.test(message))return '千牛重要消息遮挡了“编辑商品”，点击超时；本件尚未读取价格，可继续重试。';
  return String(message).replace(/\u001b\[[0-9;]*m/g,'');
}
