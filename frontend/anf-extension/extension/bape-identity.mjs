import {bapeSite,openBape} from './bape-page.mjs';

// Opening a session only probes identity. Discard the session here so no
// operator, document or callable export capability crosses the status bridge.
export async function inspectBapeIdentity(browser) {
  try {
    if(!await browser.permissions.contains(bapeSite))return 'permission';
    await openBape(browser,new AbortController().signal);
    return await browser.permissions.contains(bapeSite)?'verified':'permission';
  }catch(error){
    if(error?.message==='BAPE_PERMISSION')return 'permission';
    if(error?.message==='BAPE_LOGIN'&&['missing','login','wrongShop'].includes(error.cause))return error.cause;
    if(error?.message==='BAPE_IDENTITY'&&error.cause==='ambiguous')return 'ambiguous';
    return 'unknown';
  }
}
