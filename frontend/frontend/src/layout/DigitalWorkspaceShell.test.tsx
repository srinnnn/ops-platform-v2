import React from 'react';
import {cleanup, fireEvent, render, screen, within} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {afterEach, expect, it, vi} from 'vitest';
import type {CoreEmployee} from '../api/core';
import DigitalWorkspaceShell from './DigitalWorkspaceShell';
import {adminGroups} from '../admin/adminNavigation';
import rscLogo from '../assets/baozun-rsc.png';

vi.mock('./UserMenu.jsx',()=>({default:()=> <button>合成账户</button>}));
afterEach(cleanup);
const user={employee_id:'synthetic',name:'合成身份',is_superadmin:true} as CoreEmployee;

it('confirmed employee glyphs retain accessible labels and feedback after execution history',()=>{
  const labels=['工作总览','P1 数据工作台','P2 素材工作台','P3 配置工作台','P4 复查工作台','我的工作流','执行计划','执行记录','使用反馈'];
  render(<MemoryRouter><DigitalWorkspaceShell kind="employee" user={user} current="工作总览"
    groups={[{label:'工作空间',links:labels.map((label,index)=>({label,path:'/workspace/'+index,icon:'home'}))}]}
    extraLinks={[]} toolsLabel="帮助"><p>工作区</p></DigitalWorkspaceShell></MemoryRouter>);
  const nav=within(screen.getByRole('navigation',{name:'工作空间'}));
  expect(nav.getAllByRole('link').map(link=>link.getAttribute('aria-label'))).toEqual(labels);
  expect(nav.getAllByRole('link').map(link=>link.querySelector('[aria-hidden=true]')?.textContent))
    .toEqual(['⌂','▤','▧','⚙','✓','▧','◷','↺','✎']);
  expect(screen.getByRole('link',{name:'管理中心'}).getAttribute('href')).toBe('/admin/cockpit');
  expect(screen.getByRole('link',{name:'员工数字工作站'}).querySelector('img')?.getAttribute('src')).toBe(rscLogo);
});

it('confirmed admin glyphs retain one cockpit and a return path with problem handling last',()=>{
  render(<MemoryRouter><DigitalWorkspaceShell kind="admin" user={user} current="综合驾驶舱"
    groups={adminGroups()} extraLinks={[]} toolsLabel="管理工具"><p>管理区</p></DigitalWorkspaceShell></MemoryRouter>);
  const nav=within(screen.getByRole('navigation',{name:'全平台管理'}));
  expect(nav.getAllByRole('link').map(link=>link.getAttribute('aria-label')))
    .toEqual(['综合驾驶舱','效率分析','品牌运营','业务运行','系统监控','安全与审计','员工管理','问题处理']);
  expect(nav.getAllByRole('link').map(link=>link.querySelector('[aria-hidden=true]')?.textContent))
    .toEqual(['▦','◴','◇','⌘','⌁','⬡','♙','✎']);
  expect(screen.getByRole('link',{name:'返回员工工作站'}).getAttribute('href')).toBe('/workspace');
  expect(within(screen.getByRole('complementary')).getByRole('link',{name:'管理中心'}).querySelector('img')?.getAttribute('src')).toBe(rscLogo);
});

it.each(['employee','admin'] as const)('帮助入口只保留真实操作，%s同类菜单支持关闭及焦点返回',kind=>{
  const labels=['Chrome 插件','使用反馈','我的操作'],paths=['/downloads','/workspace/feedback','/operations'];
  render(<MemoryRouter><DigitalWorkspaceShell kind={kind} user={user} current="工作总览" groups={[{label:'工作空间',links:[{label:'工作总览',path:'/workspace',icon:'home'}]}]} extraLinks={labels.map((label,i)=>({label,path:paths[i]}))} toolsLabel="帮助"><button>工作区操作</button></DigitalWorkspaceShell></MemoryRouter>);
  const trigger=screen.getByText('帮助',{selector:'summary span'}).closest('summary')!,details=trigger.closest('details')!;
  details.open=true;const menu=screen.getByRole('navigation',{name:'帮助入口'});
  expect(menu.querySelector('p')).toBeNull();expect(menu.textContent).not.toContain('V4');
  expect(within(menu).getAllByRole('link').map(link=>link.textContent)).toEqual(labels);
  expect(within(menu).getAllByRole('link').map(link=>link.getAttribute('href'))).toEqual(paths);
  within(menu).getByRole('link',{name:'Chrome 插件'}).focus();fireEvent.keyDown(document.activeElement!,{key:'Escape'});
  expect(details.open).toBe(false);expect(document.activeElement).toBe(trigger);
  details.open=true;fireEvent.pointerDown(screen.getByRole('button',{name:'工作区操作'}));expect(details.open).toBe(false);
  details.open=true;fireEvent.click(within(menu).getByRole('link',{name:'Chrome 插件'}));expect(details.open).toBe(false);
});
