import { operationReceiptsEnabled } from '../api/operations';
import { cockpitPages } from './cockpitPages';

type CockpitSection = keyof typeof cockpitPages;
const cockpit: [CockpitSection, string][] = [
  ['overview', 'brands'], ['efficiency', 'clock'], ['brands', 'package'],
  ['dictionary', 'data'], ['business', 'activity'],
  ['feedback', 'help'],
];

export function cockpitPath(section: CockpitSection) {
  return section === 'overview' ? '/admin/cockpit' : '/admin/cockpit/' + section;
}

export const adminAreas = {
  security: {title:'安全与审核', icon:'shield', tabs:[{id:'audit',label:'审计记录'},{id:'statistics',label:'使用统计'}]},
  employees: {title:'员工管理', icon:'people', tabs:[{id:'employees',label:'员工账号'},{id:'roles',label:'角色模板'},{id:'grants',label:'员工授权'}]},
};
export type AdminArea = keyof typeof adminAreas;

export function areaPath(area:AdminArea, tab?:string, search?:URLSearchParams) {
  const params=new URLSearchParams(search);
  params.delete('tab');
  if(tab && tab!==adminAreas[area].tabs[0].id)params.set('tab',tab);
  return '/admin/cockpit/'+area+(params.size?'?'+params:'');
}

export function findAdminArea(section:string) {
  return (Object.keys(adminAreas) as AdminArea[]).find(area=>adminAreas[area].tabs.some(tab=>tab.id===section));
}

const detailGroups: [string, [string, string, string][]][] = [
  ['品牌与项目', [['brands', '品牌管理', 'brands'], ['applications', '应用目录', 'layers']]],
  ['数据与资源', [['files', '文件访问', 'download'],
    ['automation', '自动化资源', 'settings'], ['warehouse', '受控数仓', 'data']]],
];

const detailNavigation = detailGroups.map(([label, items]) => ({
  label,
  links: items.map(([section, name, icon]) => ({ path: '/admin/' + section, label: name, icon })),
}));

export function adminDetailTitle(section: string) {
  return detailNavigation.flatMap(group => group.links).find(link => link.path === '/admin/' + section)?.label;
}

export function adminGroups(params?: URLSearchParams) {
  const search = params?.toString();
  const links = cockpit.map(([section, icon]) => ({
    path: cockpitPath(section) + (search ? '?' + search : ''),
    label: cockpitPages[section].label,
    icon,
  }));
  const areas=(Object.keys(adminAreas) as AdminArea[]).map(area=>({
    path:areaPath(area),label:adminAreas[area].title,icon:adminAreas[area].icon,
  }));
  return [{label: '全平台管理', links:[...links,...areas]}, ...detailNavigation];
}

export function adminTools() {
  const links = [{path: '/workspace', label: '员工数字工作站'}];
  if (operationReceiptsEnabled()) links.push({path: '/operations', label: '我的操作记录'});
  return links;
}
