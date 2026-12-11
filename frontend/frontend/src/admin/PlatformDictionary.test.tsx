import React from 'react';
import {act,cleanup,fireEvent,render,screen,waitFor,within} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import {MemoryRouter,Routes,Route} from 'react-router-dom';
import {ApiError,coreRequest,coreAll,type CoreEmployee} from '../api/core';
import PlatformDictionary from './PlatformDictionary';
import StationCockpit from './StationCockpit';
import {adminTools} from './adminNavigation';

vi.mock('../api/core',async load=>({...await load<typeof import('../api/core')>(),coreRequest:vi.fn(),coreAll:vi.fn()}));
vi.mock('../auth/AuthProvider.jsx',()=>({useAuth:()=>({refresh:vi.fn()})}));
afterEach(()=>{cleanup();vi.resetAllMocks();});
// 以下名称、定义、编号、数量均为合成契约资料，不代表腾讯真实字段或文档内容。
const fixture={
  "schema_version": 2,
  "platform_id": "tencent-youshu",
  "platform_name": "腾讯有数",
  "catalog_version": "v2",
  "versions": [
    "v2",
    "v1"
  ],
  "catalog_sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "status": "evidence_and_gaps_verified",
  "coverage": {
    "candidates": 3,
    "ui_occurrences": 3,
    "named_configuration_occurrences": 2,
    "unnamed_configuration_occurrences": 1,
    "complete_configuration_reports": 1
  },
  "sources": [
    {
      "id": "synthetic-ui",
      "kind": "ui_observation",
      "origin": "https://youshu.tencent.com",
      "path": null,
      "article_id": null,
      "evidence_file": "synthetic-ui.json",
      "evidence_sha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "checked_at": "2026-12-11"
    },
    {
      "id": "synthetic-model",
      "kind": "model_configuration",
      "origin": "https://bi.zhls.qq.com",
      "path": "/server/api/widget/list",
      "article_id": null,
      "evidence_file": "synthetic-model.json",
      "evidence_sha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "checked_at": "2026-12-11"
    },
    {
      "id": "synthetic-article",
      "kind": "official_document",
      "origin": "https://youshu.tencent.com",
      "path": "/portal-web/help.html",
      "article_id": 526,
      "evidence_file": "synthetic-article.json",
      "evidence_sha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "checked_at": "2026-12-11"
    },
    {
      "id": "synthetic-metrics",
      "kind": "official_document",
      "origin": "https://mp.zhls.qq.com",
      "path": "/youshu-docs/manual/youshu/metrics.html",
      "article_id": null,
      "evidence_file": "synthetic-metrics.json",
      "evidence_sha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "checked_at": "2026-12-11"
    },
    {
      "id": "synthetic-notice",
      "kind": "platform_notice",
      "origin": "https://youshu.tencent.com",
      "path": "/dc/auto/report/page",
      "article_id": null,
      "evidence_file": "synthetic-notice.json",
      "evidence_sha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "checked_at": "2026-12-11"
    }
  ],
  "definitions": [
    {
      "id": "synthetic-related",
      "label": "合成参考项",
      "source_id": "synthetic-article",
      "document_path": [
        "合成文档",
        "合成参考分组"
      ],
      "attributes": {
        "definition": "仅供参考，不是本字段定义",
        "unit": null,
        "grain": "合成参考周期",
        "refresh_frequency": null,
        "formula": null
      },
      "conflict_group": "synthetic-conflict",
      "warnings": [
        "合成来源冲突待核实"
      ],
      "location": {
        "html_line": 1,
        "global_paragraph_ordinal": 2
      }
    },
    {
      "id": "synthetic-matched",
      "label": "合成已匹配",
      "source_id": "synthetic-metrics",
      "document_path": [
        "合成文档",
        "合成分组"
      ],
      "attributes": {
        "definition": "仅限测试的已匹配定义",
        "unit": null,
        "grain": "合成日粒度",
        "refresh_frequency": null,
        "formula": null
      },
      "conflict_group": null,
      "warnings": [],
      "location": {
        "html_line": 3,
        "global_paragraph_ordinal": 4
      }
    }
  ],
  "conventions": [
    {
      "id": "synthetic-notice",
      "name": "合成交易概念",
      "source_id": "synthetic-notice",
      "source_pointer": "/verified_definition_rows/0",
      "order_basis": "仅限测试的独立概念说明",
      "amount_basis": "仅限测试的金额说明",
      "applicability": "未自动应用于同名字段"
    }
  ],
  "datasets": [
    {
      "id": "synthetic-a",
      "name": "合成入口甲",
      "section": "合成栏目甲",
      "navigation_group": "",
      "source_standardness": "unverified",
      "evidence_status": "observed",
      "configuration_status": "complete_single_response",
      "coverage_status": "partial",
      "gaps": [
        "合成资料完整性待核实"
      ],
      "ui_fields": [
        {
          "id": "ui-000",
          "name": "合成同名",
          "raw_label": "合成同名",
          "position": 0,
          "source_id": "synthetic-ui",
          "source_pointer": "/records/0/fields/0",
          "semantic_status": "related_reference",
          "attributes": {
            "definition": null,
            "unit": null,
            "grain": null,
            "refresh_frequency": null,
            "formula": null
          },
          "references": [
            {
              "reference_id": "synthetic-related",
              "relation": "reference_only"
            }
          ],
          "role": "metric_card",
          "group_label": "合成分组",
          "group_order": 1,
          "parent_candidates": []
        },
        {
          "id": "ui-001",
          "name": "合成已匹配",
          "raw_label": "合成已匹配",
          "position": 1,
          "source_id": "synthetic-ui",
          "source_pointer": "/records/0/fields/1",
          "semantic_status": "document_matched",
          "attributes": {
            "definition": "仅限测试的已匹配定义",
            "unit": null,
            "grain": "合成日粒度",
            "refresh_frequency": null,
            "formula": null
          },
          "references": [
            {
              "reference_id": "synthetic-matched",
              "relation": "matched"
            }
          ],
          "role": "metric_card",
          "group_label": "合成分组",
          "group_order": 1,
          "parent_candidates": []
        }
      ],
      "model_fields": [
        {
          "id": "model-91001-0",
          "name": "合成同名",
          "widget_id": 91001,
          "model_field_id": 97531,
          "widget_field_id": 97631,
          "raw_field_type_code": 2,
          "raw_table_field_type_code": 3,
          "physical_column_name": null,
          "physical_type": null,
          "api_key": null,
          "source_id": "synthetic-model",
          "source_pointer": "/widgets/0/fields/0",
          "semantic_status": "unknown",
          "attributes": {
            "definition": null,
            "unit": null,
            "grain": null,
            "refresh_frequency": null,
            "formula": null
          },
          "references": []
        },
        {
          "id": "model-91001-1",
          "name": "合成时间，30分钟粒度",
          "widget_id": 91001,
          "model_field_id": 97532,
          "widget_field_id": 97632,
          "raw_field_type_code": 2,
          "raw_table_field_type_code": 3,
          "physical_column_name": null,
          "physical_type": null,
          "api_key": null,
          "source_id": "synthetic-model",
          "source_pointer": "/widgets/0/fields/0",
          "semantic_status": "configuration_label_explicit",
          "attributes": {
            "definition": null,
            "unit": null,
            "grain": "30分钟",
            "refresh_frequency": null,
            "formula": null
          },
          "references": []
        }
      ],
      "unnamed_configuration_entries": [
        {
          "id": "model-91001-2",
          "name": " ",
          "widget_id": 91001,
          "model_field_id": 97533,
          "widget_field_id": 97633,
          "raw_field_type_code": 2,
          "raw_table_field_type_code": 3,
          "physical_column_name": null,
          "physical_type": null,
          "api_key": null,
          "source_id": "synthetic-model",
          "source_pointer": "/widgets/0/fields/0",
          "semantic_status": "unknown",
          "attributes": {
            "definition": null,
            "unit": null,
            "grain": null,
            "refresh_frequency": null,
            "formula": null
          },
          "references": []
        }
      ],
      "widgets": [
        {
          "id": 91001,
          "title": "合成图表",
          "parent_id": null
        }
      ]
    },
    {
      "id": "synthetic-b",
      "name": "合成入口乙",
      "section": "合成栏目乙",
      "navigation_group": "",
      "source_standardness": "unverified",
      "evidence_status": "observed",
      "configuration_status": "unverified",
      "coverage_status": "partial",
      "gaps": [
        "合成资料完整性待核实"
      ],
      "ui_fields": [
        {
          "id": "ui-000",
          "name": "合成另一标签",
          "raw_label": "合成另一标签",
          "position": 0,
          "source_id": "synthetic-ui",
          "source_pointer": "/records/0/fields/0",
          "semantic_status": "unknown",
          "attributes": {
            "definition": null,
            "unit": null,
            "grain": null,
            "refresh_frequency": null,
            "formula": null
          },
          "references": [],
          "role": "metric_card",
          "group_label": "合成分组",
          "group_order": 1,
          "parent_candidates": []
        }
      ],
      "model_fields": [],
      "unnamed_configuration_entries": [],
      "widgets": []
    },
    {
      "id": "synthetic-unavailable",
      "name": "合成未配源入口",
      "section": "合成栏目甲",
      "navigation_group": "",
      "source_standardness": "unverified",
      "evidence_status": "datasource_not_configured",
      "configuration_status": "datasource_not_configured",
      "coverage_status": "partial",
      "gaps": [
        "合成资料完整性待核实"
      ],
      "ui_fields": [],
      "model_fields": [],
      "unnamed_configuration_entries": [],
      "widgets": []
    }
  ]
};
const catalog=()=>structuredClone(fixture);
function exportCatalog(){
  const value=catalog();
  const exportFields=Array.from({length:24},(_,position)=>({
    id:'synthetic-export-'+position,
    name:position===0?'合成同名':'合成导出列'+(position+1),
    source_id:'synthetic-export',
    source_pointer:'/columns/'+position,
    semantic_status:'unknown',
    attributes:{definition:null,unit:null,grain:null,refresh_frequency:null},
    references:[],
    role:'export_column',
    group_label:'合成导出分组',
    position,
    parent_candidates:[],
  }));
  return {...value,
    coverage:{...value.coverage,export_column_occurrences:24},
    sources:[...value.sources,{
      id:'synthetic-export',kind:'provided_export_schema',origin:null,path:null,article_id:null,
      evidence_file:'synthetic-export-schema.json',evidence_sha256:'c'.repeat(64),checked_at:'2026-12-11',
    }],
    datasets:value.datasets.map(item=>item.id==='synthetic-a'?{...item,export_fields:exportFields}:item),
  };
}
const ready=()=>screen.findByRole('region',{name:'合成栏目甲 / 合成入口甲'});
function fieldDetails(region:HTMLElement,name:string){
  return within(region).getAllByText(name,{selector:'summary'}).map(node=>node.closest('details')!);
}
function ownAttribute(details:HTMLElement,label:string){
  const term=within(details).getAllByText(label,{selector:'dt'}).find(node=>node.closest('details')===details);
  return term?.nextElementSibling?.textContent;
}

it('同名页面标签和模型记录分开，未知属性不变成已确认类型',async()=>{
  vi.mocked(coreRequest).mockResolvedValue(catalog());render(<PlatformDictionary/>);
  const region=await ready();const records=fieldDetails(region,'合成同名');
  expect(records).toHaveLength(2);
  const pageRecord=records.find(node=>within(node).queryByText(/页面位置1/))!;
  const modelRecord=records.find(node=>within(node).queryByText('模型字段编号'))!;
  expect(pageRecord).toBeTruthy();expect(modelRecord).toBeTruthy();
  expect(within(pageRecord).queryByText('模型字段编号')).toBeNull();
  expect(within(modelRecord).getByText('97531')).toBeTruthy();
  expect(ownAttribute(pageRecord,'字段定义')).toBe('待核实');
  expect(ownAttribute(modelRecord,'字段定义')).toBe('待核实');
  expect(within(modelRecord).getByText('取数接口键').nextElementSibling?.textContent).toBe('待核实');
  expect(within(modelRecord).getByText('物理列 / 类型').nextElementSibling?.textContent).toBe('待核实 / 待核实');
  expect(screen.getByText(/出现次数包含重复，不代表唯一指标总数/)).toBeTruthy();
  expect(within(region).getByText('空名配置（1条）')).toBeTruthy();
});
it('导出列独立保留原顺序和来源，不冒充页面标签、模型身份或已确认口径',async()=>{
  vi.mocked(coreRequest).mockResolvedValue(exportCatalog());render(<PlatformDictionary/>);
  const region=await ready();
  expect(within(region).getByRole('heading',{name:'导出字段'})).toBeTruthy();
  expect(within(region).getByText('已核对导出列名与顺序，统计口径仍按各项来源核实。')).toBeTruthy();
  const sameName=fieldDetails(region,'合成同名');expect(sameName).toHaveLength(3);
  const exported=sameName.find(node=>within(node).queryByText('合成导出分组 · 导出列位置1'))!;
  expect(exported).toBeTruthy();
  expect(within(exported).queryByText(/页面位置|模型字段编号|组件字段编号|物理列|取数接口键/)).toBeNull();
  expect(within(exported).getByText('定义待核实')).toBeTruthy();
  for(const label of ['字段定义','单位','统计粒度','更新频率'])expect(ownAttribute(exported,label)).toBe('待核实');
  expect(within(exported).getByText('用户提供的导出表结构 · 2026-12-11')).toBeTruthy();
  expect(within(exported).queryByText('查看官方资料')).toBeNull();
  const first=within(region).getByText('合成导出分组 · 导出列位置1');
  const last=within(region).getByText('合成导出分组 · 导出列位置24');
  expect(first.compareDocumentPosition(last)&Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.getByText('另已核对24次导出列出现。')).toBeTruthy();
  expect(screen.getByText(/3次页面标签出现，2次有名模型配置出现/)).toBeTruthy();
});
it('只有导出字段的入口可搜索，空导出数组不显示新分组',async()=>{
  const value=exportCatalog();
  value.datasets=value.datasets.map(item=>({...item,ui_fields:[],model_fields:[]}));
  vi.mocked(coreRequest).mockResolvedValue(value);render(<PlatformDictionary/>);await ready();
  expect(screen.queryByText('当前所选范围未取得可展示字段，请查看入口的待核实范围。')).toBeNull();
  fireEvent.change(screen.getByRole('searchbox'),{target:{value:'合成导出列24'}});
  const region=screen.getByRole('region',{name:'合成栏目甲 / 合成入口甲'});
  expect(fieldDetails(region,'合成导出列24')).toHaveLength(1);
  expect(screen.queryByText('没有匹配的字段。')).toBeNull();
  expect(screen.queryByRole('heading',{name:'页面标签'})).toBeNull();
  expect(screen.queryByRole('heading',{name:'模型配置'})).toBeNull();
  expect(screen.queryByRole('region',{name:'合成栏目乙 / 合成入口乙'})).toBeNull();
  fireEvent.change(screen.getByRole('searchbox'),{target:{value:''}});
  fireEvent.change(screen.getByRole('combobox',{name:'分析入口'}),{target:{value:'synthetic-a'}});
  vi.mocked(coreRequest).mockResolvedValue({...value,catalog_version:'v1',datasets:value.datasets.map(item=>({...item,export_fields:[]}))});
  // 重读后空数组仍是有效旧契约的可选增量，不产生空的导出分组。
  fireEvent.change(screen.getByRole('combobox',{name:'版本'}),{target:{value:'v1'}});
  await ready();expect(screen.queryByRole('heading',{name:'导出字段'})).toBeNull();
});
it('旧资料v1缺少导出属性仍可查看并与新增版本切换',async()=>{
  vi.mocked(coreRequest).mockResolvedValueOnce(exportCatalog()).mockResolvedValueOnce({...catalog(),catalog_version:'v1'});
  render(<PlatformDictionary/>);await ready();
  fireEvent.change(screen.getByRole('combobox',{name:'版本'}),{target:{value:'v1'}});await ready();
  expect(screen.getByText('版本 v1')).toBeTruthy();
  expect(screen.getByText('合成已匹配',{selector:'summary'})).toBeTruthy();
  expect(screen.queryByRole('heading',{name:'导出字段'})).toBeNull();
  expect(screen.queryByText(/另已核对.*导出列出现/)).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
});
it('相关参考不覆盖定义，已匹配定义和原名明示粒度分别呈现',async()=>{
  vi.mocked(coreRequest).mockResolvedValue(catalog());render(<PlatformDictionary/>);
  const region=await ready();
  const related=fieldDetails(region,'合成同名').find(node=>within(node).queryByText(/页面位置1/))!;
  expect(ownAttribute(related,'字段定义')).toBe('待核实');
  expect(within(related).getByText('相关资料（未作为字段定义） · 合成参考项')).toBeTruthy();
  expect(within(related).getByText('同名口径存在冲突，未自动采用。')).toBeTruthy();
  expect(within(related).getByText('仅供参考，不是本字段定义')).toBeTruthy();
  const matched=fieldDetails(region,'合成已匹配')[0];
  expect(ownAttribute(matched,'字段定义')).toBe('仅限测试的已匹配定义');
  expect(ownAttribute(matched,'统计粒度')).toBe('合成日粒度');
  expect(ownAttribute(matched,'单位')).toBe('待核实');
  const explicit=fieldDetails(region,'合成时间，30分钟粒度')[0];
  expect(within(explicit).getByText('仅原名粒度已核实')).toBeTruthy();
  expect(ownAttribute(explicit,'统计粒度')).toBe('30分钟');
  expect(ownAttribute(explicit,'字段定义')).toBe('待核实');
  expect(screen.getByText('以下为后台公告中的独立概念，未自动绑定到同名字段。')).toBeTruthy();
});
it('栏目和入口限制范围，支持模型编号搜索与无匹配提示',async()=>{
  vi.mocked(coreRequest).mockResolvedValue(catalog());render(<PlatformDictionary/>);await ready();
  fireEvent.change(screen.getByRole('combobox',{name:'栏目'}),{target:{value:'合成栏目乙'}});
  expect(screen.queryByRole('region',{name:'合成栏目甲 / 合成入口甲'})).toBeNull();
  expect(screen.getByRole('region',{name:'合成栏目乙 / 合成入口乙'})).toBeTruthy();
  expect(within(screen.getByRole('combobox',{name:'分析入口'})).queryByRole('option',{name:/合成入口甲/})).toBeNull();
  fireEvent.change(screen.getByRole('combobox',{name:'栏目'}),{target:{value:'合成栏目甲'}});
  fireEvent.change(screen.getByRole('combobox',{name:'分析入口'}),{target:{value:'synthetic-a'}});
  fireEvent.change(screen.getByRole('searchbox'),{target:{value:'97531'}});
  expect(fieldDetails(screen.getByRole('region',{name:'合成栏目甲 / 合成入口甲'}),'合成同名')).toHaveLength(1);
  expect(screen.queryByRole('heading',{name:'页面标签'})).toBeNull();
  fireEvent.change(screen.getByRole('searchbox'),{target:{value:'绝不匹配的合成查询'}});
  expect(screen.getByText('没有匹配的字段。')).toBeTruthy();
  fireEvent.change(screen.getByRole('combobox',{name:'分析入口'}),{target:{value:'synthetic-unavailable'}});
  expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('');
});
it('文章链接带正确编号，配置接口和公告页不伪装官方文档',async()=>{
  vi.mocked(coreRequest).mockResolvedValue(catalog());render(<PlatformDictionary/>);await ready();
  const links=screen.getAllByText('查看官方资料',{selector:'a'}).map(node=>node.getAttribute('href'));
  expect(new Set(links)).toEqual(new Set(['https://youshu.tencent.com/portal-web/help.html?p=526','https://mp.zhls.qq.com/youshu-docs/manual/youshu/metrics.html']));
  expect(links.some(link=>link?.includes('/server/api/widget/list')||link?.includes('/dc/auto/report/page'))).toBe(false);
});
it('未配源入口保留缺口，不冒充平台没有字段',async()=>{
  vi.mocked(coreRequest).mockResolvedValue(catalog());render(<PlatformDictionary/>);await ready();
  fireEvent.change(screen.getByRole('combobox',{name:'分析入口'}),{target:{value:'synthetic-unavailable'}});
  expect(screen.getByText('当前报表数据源未配置；未取得字段，不表示报表无字段。')).toBeTruthy();
  expect(screen.getByText('合成资料完整性待核实')).toBeTruthy();
  expect(screen.getByText('当前所选范围未取得可展示字段，请查看入口的待核实范围。')).toBeTruthy();
  expect(screen.queryByText('没有字段')).toBeNull();
});
it.each([401,403])('权限失败%s不冒充空目录，手动读取可恢复',async status=>{
  vi.mocked(coreRequest).mockRejectedValueOnce(new ApiError(status,'PERMISSION_DENIED')).mockResolvedValueOnce(catalog());
  render(<PlatformDictionary/>);
  expect((await screen.findByRole('alert')).textContent).toContain('没有查看平台数据字典的权限');
  expect(screen.queryByText(/当前所选范围未取得/)).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'重新读取'}));await ready();
});
it('不兼容格式拒绝展示，重读正确格式可恢复',async()=>{
  vi.mocked(coreRequest).mockResolvedValueOnce({...catalog(),schema_version:1}).mockResolvedValueOnce(catalog());
  render(<PlatformDictionary/>);expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.queryByText(/当前可见范围/)).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'重新读取'}));await ready();
});
it('版本失败清除旧内容，重试保持所选版本',async()=>{
  vi.mocked(coreRequest).mockResolvedValueOnce(catalog()).mockRejectedValueOnce(new ApiError(503,'DEPENDENCY_UNAVAILABLE')).mockResolvedValueOnce({...catalog(),catalog_version:'v1'});
  render(<PlatformDictionary/>);await ready();
  fireEvent.change(screen.getByRole('combobox',{name:'版本'}),{target:{value:'v1'}});
  await screen.findByRole('alert');expect(screen.queryByText('合成已匹配',{selector:'summary'})).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'重新读取'}));await ready();
  expect(screen.getByText('版本 v1')).toBeTruthy();
  expect(vi.mocked(coreRequest).mock.calls[2][0]).toContain('version=v1');
});
it('版本切换重置筛选，迟到旧请求不能覆盖当前版本',async()=>{
  let resolveOld:(value:ReturnType<typeof catalog>)=>void=()=>{};
  const pending=new Promise<ReturnType<typeof catalog>>(resolve=>{resolveOld=resolve;});
  vi.mocked(coreRequest).mockResolvedValueOnce(catalog()).mockReturnValueOnce(pending).mockResolvedValueOnce(catalog());
  render(<PlatformDictionary/>);await ready();
  fireEvent.change(screen.getByRole('combobox',{name:'栏目'}),{target:{value:'合成栏目甲'}});
  fireEvent.change(screen.getByRole('searchbox'),{target:{value:'97531'}});
  fireEvent.change(screen.getByRole('combobox',{name:'版本'}),{target:{value:'v1'}});
  expect(screen.queryByText('合成同名',{selector:'summary'})).toBeNull();
  expect((screen.getByRole('combobox',{name:'栏目'}) as HTMLSelectElement).value).toBe('');
  expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('');
  fireEvent.change(screen.getByRole('combobox',{name:'版本'}),{target:{value:'v2'}});await ready();
  await act(async()=>{resolveOld({...catalog(),catalog_version:'v1',datasets:[]});});
  expect(screen.getByText('版本 v2')).toBeTruthy();
  expect(screen.getByRole('region',{name:'合成栏目甲 / 合成入口甲'})).toBeTruthy();
});
it('管理员链接清除品牌条件，普通员工被页面拒绝',async()=>{
  expect(adminTools(new URLSearchParams('brand_id=synthetic-brand&window=7d')).find(item=>item.label==='数据字典')?.path).toBe('/admin/cockpit/dictionary');
  render(<MemoryRouter><StationCockpit user={{employee_id:'synthetic-employee',is_superadmin:false} as CoreEmployee}/></MemoryRouter>);
  expect(screen.getByRole('alert').textContent).toContain('无系统管理权限');
  await waitFor(()=>expect(coreRequest).not.toHaveBeenCalled());
});
it('管理员旧地址带品牌时只请求平台字典，不加载品牌',async()=>{
  vi.mocked(coreRequest).mockResolvedValue(catalog());
  render(<MemoryRouter initialEntries={['/admin/cockpit/dictionary?brand_id=synthetic-old']}><Routes><Route path="/admin/cockpit/:section" element={<StationCockpit user={{employee_id:'synthetic-admin',name:'合成管理员',is_superadmin:true} as CoreEmployee}/>}/></Routes></MemoryRouter>);
  await ready();expect(coreAll).not.toHaveBeenCalled();
  expect(vi.mocked(coreRequest).mock.calls.every(([url])=>url==='/admin/platform-dictionary?platform=tencent-youshu')).toBe(true);
  expect(screen.queryByRole('combobox',{name:'品牌范围'})).toBeNull();
  expect(document.title).toBe('数据字典 · 管理中心');
});

it('整表结构已核对时展示后台组件，原文说明及冲突不成为字段定义',async()=>{
  const value=exportCatalog();
  value.datasets=value.datasets.map(item=>({...item,...(item.id==='synthetic-a'?{
    export_fields:('export_fields' in item?item.export_fields:undefined)?.map(field=>({...field,parent_candidates:[{widget_id:501,title:'合成已核组件'}]})),
    report_notes:[{id:'note-000',widget_id:501,content:'合成说明：按单日统计\n同名说明：表达甲\n同名说明：表达乙',source_id:'synthetic-configuration',source_pointer:'/notes/0/note',warnings:['原文同名说明存在不同计算表达，未自动选用。']}],
  }:{})}));
  vi.mocked(coreRequest).mockResolvedValue(value);render(<PlatformDictionary/>);const region=await ready();
  const exported=fieldDetails(region,'合成同名').find(node=>within(node).queryByText('合成导出分组 · 导出列位置1'))!;
  expect(within(exported).getByText('已核对整表列名与顺序，对应后台组件：合成已核组件（501）。')).toBeTruthy();
  expect(ownAttribute(exported,'字段定义')).toBe('待核实');
  expect(within(exported).queryByText(/同名说明：/)).toBeNull();
  const note=within(region).getByText('报表口径原文（组件501）',{selector:'summary'}).closest('details')!;
  expect(within(note).getByText('以下为本报表后台配置原文，未自动绑定到同名字段。')).toBeTruthy();
  expect(within(note).getByText('原文同名说明存在不同计算表达，未自动选用。')).toBeTruthy();
  expect(within(note).getByText('同名说明：表达甲')).toBeTruthy();expect(within(note).getByText('同名说明：表达乙')).toBeTruthy();
  fireEvent.change(screen.getByRole('searchbox'),{target:{value:'合成说明'}});
  expect(screen.getByRole('region',{name:'合成栏目甲 / 合成入口甲'})).toBeTruthy();
  expect(screen.queryByText('没有匹配的字段。')).toBeNull();
});
