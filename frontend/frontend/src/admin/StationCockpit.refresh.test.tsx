import React from 'react';
import {act,cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import {MemoryRouter,Route,Routes} from 'react-router-dom';
import {coreAll,coreRequest,type CoreEmployee} from '../api/core';
import StationCockpit from './StationCockpit';

const {refresh}=vi.hoisted(()=>({refresh:vi.fn()}));
vi.mock('../auth/AuthProvider.jsx',()=>({useAuth:()=>({refresh})}));
vi.mock('../layout/DigitalWorkspaceShell',()=>({default:({children}:{children:React.ReactNode})=><main>{children}</main>,DeskPageHeading:()=>null}));
vi.mock('../api/core',async original=>({...await original<typeof import('../api/core')>(),coreAll:vi.fn(),coreRequest:vi.fn()}));
vi.mock('./DispatchSummary',()=>({default:({overview}:{overview:(summary:unknown)=>React.ReactNode})=>overview({rows:[],total:0,error:''})}));
afterEach(()=>{cleanup();vi.restoreAllMocks();vi.mocked(coreAll).mockReset();vi.mocked(coreRequest).mockReset();refresh.mockReset();});

it('定时核对期间保留当前采集抽屉，读取失败和返回页面仍立即清除旧范围',async()=>{
  const dialog=HTMLDialogElement.prototype;
  const old=Object.getOwnPropertyDescriptors(dialog);
  Object.defineProperty(dialog,'showModal',{configurable:true,value(this:HTMLDialogElement){this.setAttribute('open','');}});
  Object.defineProperty(dialog,'close',{configurable:true,value(this:HTMLDialogElement){this.removeAttribute('open');}});
  const interval=vi.spyOn(window,'setInterval').mockImplementation(()=>71 as unknown as ReturnType<typeof setInterval>);
  const brands=[{brand_id:'e4df136a99874a164cf5910e8f8921c9',name:'AF',status:'ACTIVE'}];
  vi.mocked(coreAll).mockResolvedValue(brands);
  vi.mocked(coreRequest).mockRejectedValue(Error('unconnected synthetic facts'));
  try{
    render(<MemoryRouter initialEntries={['/admin/cockpit/business?brand_id='+brands[0].brand_id]}><Routes><Route path="/admin/cockpit/:section" element={<StationCockpit user={{employee_id:'admin-fixture',is_superadmin:true} as CoreEmployee}/>}/></Routes></MemoryRouter>);
    await waitFor(()=>expect(coreAll).toHaveBeenCalledTimes(1));
    const button=await screen.findByRole('button',{name:'查看P4 复查派发明细'});
    await waitFor(()=>expect(button.hasAttribute('disabled')).toBe(false));
    fireEvent.click(button);expect(screen.getByRole('dialog',{name:'P4 复查派发明细'})).toBeTruthy();
    const tick=interval.mock.calls.find(([,delay])=>delay===60_000)?.[0];if(typeof tick!=='function')throw Error('timer not registered');
    const countFacts=()=>vi.mocked(coreRequest).mock.calls.filter(([path])=>path.startsWith('/admin/business-outcomes?')).length;
    await waitFor(()=>expect(countFacts()).toBeGreaterThan(0));
    const beforeFacts=countFacts();
    let resolve!:(value:unknown[])=>void;
    vi.mocked(coreAll).mockReturnValueOnce(new Promise(r=>{resolve=r;}));
    await act(async()=>{tick();});
    expect(screen.getByRole('dialog',{name:'P4 复查派发明细'})).toBeTruthy();
    expect(countFacts()).toBe(beforeFacts);
    await act(async()=>{resolve(brands);});
    await waitFor(()=>expect(countFacts()).toBeGreaterThan(beforeFacts));
    const hidden=vi.spyOn(document,'hidden','get').mockReturnValue(true);
    const beforeHidden=vi.mocked(coreAll).mock.calls.length;
    await act(async()=>{tick();});
    expect(coreAll).toHaveBeenCalledTimes(beforeHidden);
    hidden.mockRestore();
    expect(screen.getByRole('dialog',{name:'P4 复查派发明细'})).toBeTruthy();
    vi.mocked(coreAll).mockRejectedValueOnce(Error('scope no longer readable'));
    await act(async()=>{tick();});
    expect(screen.queryByRole('dialog')).toBeNull();expect(refresh).toHaveBeenCalledTimes(1);
    vi.mocked(coreAll).mockResolvedValueOnce(brands);
    await act(async()=>{fireEvent(window,new Event('pageshow'));});
    fireEvent.click(await screen.findByRole('button',{name:'查看P4 复查派发明细'}));
    expect(screen.getByRole('dialog')).toBeTruthy();
    vi.mocked(coreAll).mockReturnValueOnce(new Promise(()=>{}));
    await act(async()=>{fireEvent(document,new Event('visibilitychange'));});
    expect(screen.queryByRole('dialog')).toBeNull();
  }finally{
    for(const name of ['showModal','close']){if(old[name])Object.defineProperty(dialog,name,old[name]);else Reflect.deleteProperty(dialog,name);}
  }
});
