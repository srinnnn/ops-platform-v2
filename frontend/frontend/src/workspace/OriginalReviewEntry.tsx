import type {ReactNode} from 'react';

export function OriginalReviewEntry({action,children}:{action:string;children:ReactNode}) {
  return <details>
    <summary>原环境 · {action}</summary>
    {children}
  </details>;
}

export function OriginalCollectionLink({href}:{href:string}) {
  return <OriginalReviewEntry action="手动打开采集程序">
    <a href={href}>打开员工客户端采集</a>
  </OriginalReviewEntry>;
}
