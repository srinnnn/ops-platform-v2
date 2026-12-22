import type {ReviewCollection} from '../api/reviewCollections';
import type {Registration} from './useBrowserRegistration';

export function canLaunchManually(task:ReviewCollection) {
  return task.execution_device!=='browser' && task.state==='QUEUED' && task.start_status==='MANUAL' && Boolean(task.execution_id) && task.collection.state!=='WAITING_LOGIN';
}

export function startNotice(task:ReviewCollection,registration?:Registration) {
  if(task.execution_device==='browser'){
    if(task.state==='QUEUED'||task.state==='SCHEDULED'){
      if(registration==='checking')return '正在核对插件执行登记…';
      if(registration==='missing')return '插件尚未登记，请先检查“我的操作”是否有待确认记录，再回原浏览器点击“核对自动执行登记”。如已关闭建单窗口，请选择同一份原表，点击“核对并继续原任务”，不要重复创建。';
      if(registration!=='registered')return '暂时无法确认插件是否已登记，请稍后重新查看原任务，不要重复创建。';
    }
    switch(task.state){
      case 'SCHEDULED': return '已排期，请在计划时间保持中台和 Pioneer 工作台打开并登录。';
      case 'QUEUED': return '等待浏览器插件接单，请保持中台和 Pioneer 工作台打开并登录。';
      case 'WAITING_FOR_USER':
      case 'AUTH_EXPIRED': return '请在 Pioneer 工作台完成登录，浏览器插件会继续原任务。';
      case 'CLAIMED': return '浏览器插件已接单。';
      case 'RUNNING':
        if(task.collection.state==='WAITING_LOGIN')return '请在 Pioneer 工作台完成登录，浏览器插件会继续原任务。';
        if(task.collection.source_state!=='AVAILABLE')return '浏览器插件正在执行。';
        return;
      case 'INCOMPLETE': return '执行结束，复查结论待核实。请在原任务查看结果。';
      default: return;
    }
  }
  if (task.collection.state==='WAITING_LOGIN' && ['RUNNING','WAITING_FOR_USER','AUTH_EXPIRED','CLAIMED','QUEUED'].includes(task.state))
    return '请在员工机的商家页面完成登录，核实店铺后将继续原任务。';
  if (task.state!=='QUEUED' && task.state!=='SCHEDULED') return;
  switch(task.start_status) {
    case 'EXPIRED': return '本次执行授权已过期，任务不会自动启动。请联系管理员核对原任务。';
    case 'UNAVAILABLE': return '暂时无法确认执行授权，请核对原电脑的连接和登录状态后再查看。';
    case 'STORE_BUSY': return '同店有任务占用，正在排队。请保持员工机运行，无需再次授权。';
    case 'AUTHORIZED': return '已授权本机执行，等待员工机领取。';
    case 'AUTO': return task.state==='SCHEDULED'?'已登记自动执行，请在计划时间保持指定电脑在线。':'已登记自动执行，等待指定电脑领取。';
    case 'MANUAL': return task.state==='SCHEDULED'?'计划已登记，尚未授权自动执行。请到点后在原任务打开员工机。':'尚未授权执行，请从原任务打开员工机。';
  }
}
