import { operationReceiptsEnabled } from '../api/operations';
import { cockpitPages } from './cockpitPages';

type CockpitSection = keyof typeof cockpitPages;
const cockpit: [CockpitSection, string][] = [
  ['overview', 'brands'], ['efficiency', 'clock'], ['brands', 'package'],
  ['business', 'activity'], ['system', 'activity'],
];

export function cockpitPath(section: CockpitSection) {
  return section === 'overview' ? '/admin/cockpit' : '/admin/cockpit/' + section;
}

export const adminAreas = {
  security: {title:'安全与审计', icon:'shield', tabs:[{id:'audit',label:'审计记录'},{id:'statistics',label:'使用统计'}]},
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

const detailLinks = [
  { path: '/admin/brands', label: '品牌管理' },
  { path: '/admin/applications', label: '应用目录' },
  { path: '/admin/files', label: '文件访问' },
  { path: '/admin/automation', label: '自动化资源' },
  { path: '/admin/warehouse', label: '受控数仓' },
];

export function adminDetailTitle(section: string) {
  return detailLinks.find(link => link.path === '/admin/' + section)?.label;
}

export function adminGroups(params?: URLSearchParams) {
  const link = (section: CockpitSection, icon: string) => ({
    path: cockpitPath(section) + cockpitSearch(section, params),
    label: cockpitPages[section].label,
    icon,
  });
  const links = cockpit.map(([section, icon]) => link(section, icon));
  const areas=(Object.keys(adminAreas) as AdminArea[]).map(area=>({
    path:areaPath(area),label:adminAreas[area].title,icon:adminAreas[area].icon,
  }));
  return [{label: '全平台管理', links:[...links,...areas,link('feedback','help')]}];
}

function cockpitSearch(section: CockpitSection, params?: URLSearchParams) {
  const search = new URLSearchParams(params);
  if (section === 'dictionary') return '';
  if (!['overview','brands','business'].includes(section)) search.delete('application_id');
  if (section !== 'efficiency') {
    search.delete('module_id');
    if (['90d','all'].includes(search.get('window') ?? '')) search.delete('window');
  }
  return search.size ? '?' + search : '';
}

export function adminTools(params?: URLSearchParams) {
  const dictionary = cockpitPath('dictionary') + cockpitSearch('dictionary', params);
  const links = [{path: dictionary, label: cockpitPages.dictionary.label}, ...detailLinks];
  if (operationReceiptsEnabled()) links.push({path: '/operations', label: '我的操作记录'});
  return links;
}
