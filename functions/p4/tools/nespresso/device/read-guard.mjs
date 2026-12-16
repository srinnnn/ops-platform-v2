export function isWriteRequest(url){
  let pathname;try{pathname=new URL(url).pathname;}catch{return false;}
  if(/\/play3\/apply\//i.test(pathname))return true;
  return /\/(?:submit|save|update|delete|remove|withdraw|cancel|record_apply)[^/]*\.(?:do|json)$/i.test(pathname);
}
