import React, {useEffect, useState} from 'react';
import {Link} from 'react-router-dom';
import {coreAll} from '../api/core';
import {readBrandMembership, readModuleMemberships} from '../api/management';
import {areaPath} from './adminNavigation';
import EmployeeFeishuIdentity from './EmployeeFeishuIdentity';

interface DirectoryBrand {brand_id:string; name:string; display_name?:string}
interface Scope {brand:DirectoryBrand; member:boolean; modules:string[]}

async function readScope(employee:string, brand:DirectoryBrand, signal:AbortSignal):Promise<Scope> {
  const membership=await readBrandMembership(employee,brand.brand_id,signal);
  const modules:string[]=[];
  if(membership.effective){
    let cursor:string|null=null;
    const seen=new Set<string>();
    do {
      const page=await readModuleMemberships(employee,brand.brand_id,cursor,signal);
      modules.push(...page.items.filter(item=>item.effective).map(item=>item.module_id));
      cursor=page.next_cursor;
      if(cursor && seen.has(cursor))throw Error('Invalid membership cursor');
      if(cursor)seen.add(cursor);
    }while(cursor);
  }
  return {brand,member:membership.effective,modules};
}

export default function EmployeeAccessDetail({employeeId,workId,uacId,status,role}:{
  employeeId:string;workId:string;uacId:string;status:string;role:boolean;
}) {
  const [scopes,setScopes]=useState<Scope[]>();
  const [failed,setFailed]=useState(false);
  useEffect(()=>{
    const controller=new AbortController();
    const signal=controller.signal;
    async function read(){
      const brands=await coreAll<DirectoryBrand>('/admin/brands',signal);
      const visible:Scope[]=[];
      for(const brand of brands){
        const scope=await readScope(employeeId,brand,signal);
        if(scope.member)visible.push(scope);
      }
      if(!signal.aborted)setScopes(visible);
    }
    void read().catch(()=>{if(!signal.aborted)setFailed(true);});
    return ()=>controller.abort();
  },[employeeId]);
  return <>
    <dl className="dw-dispatch-detail">
      <dt>工号 ID</dt><dd>{workId}</dd><dt>UAC 回传 ID</dt><dd>{uacId}</dd>
      <dt>账号状态</dt><dd>{status==='ACTIVE'?'有效':status==='INACTIVE'?'停用':'待核实'}</dd>
      <dt>角色</dt><dd>{role?'超级管理员':'员工'}</dd>
      <dt>品牌授权</dt><dd>{scopes ? scopes.map(({brand})=>brand.display_name || brand.name).join('、') || '暂无' : failed?'无法读取':'读取中…'}</dd>
      <dt>模块授权</dt><dd>{scopes ? scopes.filter(s=>s.modules.length).map(({brand,modules})=>
        (brand.display_name || brand.name)+' · '+modules.join('、')).join('；') || '暂无' : failed?'无法读取':'读取中…'}</dd>
    </dl>
    <Link className="dw-button" to={areaPath('employees','grants',new URLSearchParams({employee_id:employeeId}))}>员工授权</Link>
    <EmployeeFeishuIdentity key={employeeId} employee={employeeId} active={status==='ACTIVE'}/>
  </>;
}
