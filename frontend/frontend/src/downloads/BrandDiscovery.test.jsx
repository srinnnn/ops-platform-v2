// @vitest-environment jsdom
import React from 'react';
import {cleanup,fireEvent,render,screen} from '@testing-library/react';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import BrandDiscovery from './BrandDiscovery.jsx';
import {downloadCatalog} from './catalog.js';

const preference=vi.hoisted(()=>({reduce:false}));
vi.mock('motion/react',async original=>({...await original(),useReducedMotion:()=>preference.reduce}));
beforeEach(()=>{
  vi.stubGlobal('requestAnimationFrame',vi.fn(()=>1));vi.stubGlobal('cancelAnimationFrame',vi.fn());
  vi.stubGlobal('PointerEvent',class extends MouseEvent{constructor(type,options){super(type,options);this.pointerId=options.pointerId;this.pointerType=options.pointerType;}});
});
afterEach(()=>{cleanup();vi.unstubAllGlobals();preference.reduce=false;});
it('keeps the unauthenticated catalog empty and does not start an empty carousel',()=>{
  expect(downloadCatalog).toEqual([]);
  render(<BrandDiscovery catalog={downloadCatalog} onSelect={vi.fn()}/>);
  expect(screen.getByRole('status').textContent).toBe('暂无可展示的品牌。');
  expect(screen.queryByRole('button')).toBeNull();
  expect(requestAnimationFrame).not.toHaveBeenCalled();
});
function setup(onSelect=vi.fn()){
  const directory=Array.from({length:12},(_,i)=>({code:'demo'+i,name:'测试目录'+i,tools:[]}));
  const {container}=render(<BrandDiscovery catalog={directory} onSelect={onSelect}/>);
  const root=screen.getByRole('group',{name:'可联动拖动的品牌巡览'});
  root.setPointerCapture=vi.fn();root.hasPointerCapture=()=>false;
  container.querySelectorAll('.brand-loop-segment').forEach(e=>Object.defineProperty(e,'offsetWidth',{value:1200,configurable:true}));
  fireEvent(window,new Event('resize'));
  return {root,tracks:[...container.querySelectorAll('.brand-loop-track')],rows:[...container.querySelectorAll('.brand-loop-lane')],onSelect};
}
it('keeps disjoint brand rows, one keyboard entry per brand, and no playback button',()=>{
  const {rows}=setup();
  const codes=rows.map(row=>new Set([...row.querySelectorAll('[data-brand-code]')].map(e=>e.dataset.brandCode)));
  expect([...codes[0]].some(code=>codes[1].has(code))).toBe(false);
  expect(screen.getAllByRole('button',{name:/^查看/})).toHaveLength(12);
  expect(screen.queryByRole('button',{name:/轮播/})).toBeNull();
});
const position=track=>Number(track.style.transform.match(/translate3d\(([-\d.]+)px/)[1]);
const displacement=(after,before)=>((after-before+1800)%1200)-600;

it('moves rows in opposite directions from either row and suppresses the click after dragging',()=>{
  const {root,tracks,rows,onSelect}=setup();
  for(const [index,row] of rows.entries()){
    const button=row.querySelector('button');
    const before=tracks.map(position);
    const p={pointerId:1,pointerType:'mouse',button:0,clientX:100,clientY:50};
    fireEvent.pointerDown(button,p);
    fireEvent.pointerMove(root,{...p,clientX:240});
    expect(root.dataset.dragging).toBe('true');
    const delta=tracks.map((track,i)=>displacement(position(track),before[i]));
    expect(delta[index]).toBe(140);
    expect(delta[1-index]).toBe(-140);
    fireEvent.pointerUp(root,{...p,clientX:240});
    fireEvent.click(button,{detail:1});
    expect(onSelect).not.toHaveBeenCalled();
  }
  const button=screen.getByRole('button',{name:'查看测试目录0工具包'});
  fireEvent.pointerDown(button,{pointerId:2,pointerType:'mouse',button:0,clientX:100,clientY:50});
  fireEvent.pointerUp(button,{pointerId:2,pointerType:'mouse',button:0,clientX:100,clientY:50});
  fireEvent.click(button,{detail:1});
  expect(onSelect).toHaveBeenCalledWith('demo0');
});
it('retains vertical touch scrolling and supports manual linked dragging under reduced motion',()=>{
  preference.reduce=true;
  const {root,tracks}=setup();
  expect(requestAnimationFrame).not.toHaveBeenCalled();
  const original=tracks.map(t=>t.style.transform);
  const p={pointerId:3,pointerType:'touch',button:0,clientX:100,clientY:50};
  fireEvent.pointerDown(root,p);fireEvent.pointerMove(root,{...p,clientX:102,clientY:140});
  expect(tracks.map(t=>t.style.transform)).toEqual(original);
  fireEvent.pointerCancel(root,p);
  fireEvent.pointerDown(root,p);fireEvent.pointerMove(root,{...p,clientX:200,clientY:52});
  expect(tracks[0].style.transform).toBe('translate3d(-1100px,0,0)');
  expect(tracks[1].style.transform).toBe('translate3d(-100px,0,0)');
  expect(tracks[0].style.transform).not.toBe(original[0]);
  fireEvent.pointerCancel(root,p);
  expect(root.dataset.dragging).toBeUndefined();
});

it('continues touch dragging when implicit child capture transfers to the shared root',()=>{
  const {root,rows,tracks}=setup();
  const button=rows[1].querySelector('button');
  const p={pointerId:7,pointerType:'touch',button:0,clientX:100,clientY:50};
  fireEvent.pointerDown(button,p);
  fireEvent.pointerMove(button,{...p,clientX:130});
  // Browsers emit this when explicit capture moves from the touched child to the root.
  fireEvent.lostPointerCapture(button,p);
  expect(root.dataset.dragging).toBe('true');
  fireEvent.pointerMove(root,{...p,clientX:240});
  expect(tracks[0].style.transform).toBe('translate3d(-140px,0,0)');
  expect(tracks[1].style.transform).toBe('translate3d(-1060px,0,0)');
  fireEvent.pointerUp(root,{...p,clientX:240});
  expect(root.dataset.dragging).toBeUndefined();
});
