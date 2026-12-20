import React from 'react';
import {act,cleanup,fireEvent,render,screen,waitFor,within} from '@testing-library/react';
import {afterAll,afterEach,beforeAll,expect,it,vi} from 'vitest';
import {MemoryRouter,Routes,Route} from 'react-router-dom';
import {ApiError,coreRequest,coreAll,type CoreEmployee} from '../api/core';
import PlatformDictionary from './PlatformDictionary';
import StationCockpit from './StationCockpit';
import {adminTools} from './adminNavigation';

vi.mock('../api/core',async load=>({...await load<typeof import('../api/core')>(),coreRequest:vi.fn(),coreAll:vi.fn()}));
vi.mock('../auth/AuthProvider.jsx',()=>({useAuth:()=>({refresh:vi.fn()})}));
const dialog=HTMLDialogElement.prototype;
const methods=['showModal','close'].map(name=>[name,Object.getOwnPropertyDescriptor(dialog,name)] as const);
beforeAll(()=>{
  Object.defineProperties(dialog,{
    showModal:{configurable:true,value(this:HTMLDialogElement){this.open=true;}},
    close:{configurable:true,value(this:HTMLDialogElement){this.open=false;}},
  });
});
afterAll(()=>{
  for(const [name,descriptor] of methods){
    if(descriptor)Object.defineProperty(dialog,name,descriptor);
    else Reflect.deleteProperty(dialog,name);
  }
});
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
    "datasource_unconfigured_reports": 1,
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
          "position": 0,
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
          "position": 1,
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
          "source_pointer": "/widgets/0/fields/1",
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
          "position": 2,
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
          "source_pointer": "/widgets/0/fields/2",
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
          "source_pointer": "/records/1/fields/0",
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
function channelCatalog(){
  const value=exportCatalog();
  const first=value.datasets[0];
  if(!('export_fields' in first))throw new Error('合成入口甲缺少导出列');
  const columns=first.export_fields.map((field,index)=>({
    ...field,name:index===1?'UV':field.name,parent_candidates:[{widget_id:501,title:'合成已核组件'}],
  }));
  const models=columns.map(({name,position})=>({
    ...first.model_fields[0],id:'model-501-'+position,name,position,widget_id:501,
    model_field_id:80000+position,widget_field_id:81000+position,source_pointer:'/widgets/1/fields/'+position,
  }));
  const report={
    ...first,id:'candidate-17',name:'渠道分析',export_fields:columns,model_fields:models,
    widgets:[...first.widgets,{id:501,title:'合成已核组件',parent_id:null}],
    report_notes:[{
      id:'note-000',widget_id:501,content:'合成说明：按单日统计\n同名说明：表达甲\n同名说明：表达乙',
      source_id:'synthetic-model',source_pointer:'/notes/0/note',warnings:['原文同名说明存在不同计算表达，未自动选用。'],
    }],
  };
  return {...value,coverage:{...value.coverage,named_configuration_occurrences:models.length},
    datasets:[value.datasets[1],report,value.datasets[2]]};
}

const button=(name:string|RegExp)=>screen.getByRole('button',{name});
const click=(name:string|RegExp)=>fireEvent.click(button(name));
const overview=()=>screen.findByRole('heading',{name:'字段来源和使用情况'});
const table=(name='字段清单')=>within(screen.getByRole('table',{name}));
const select=(name:string,value:string)=>fireEvent.change(screen.getByRole('combobox',{name}),{target:{value}});
const search=(value:string)=>fireEvent.change(screen.getByRole('searchbox',{name:'搜索全部报表'}),{target:{value}});
const version=()=> (screen.getByRole('combobox',{name:'资料版本'}) as HTMLSelectElement).value;
const chooseVersion=(value:string)=>select('资料版本',value);
const readLatest='/admin/platform-dictionary?platform=tencent-youshu';

async function showLibrary(){
  await overview();
  click('平台字段库');
}
function openSummary(region:HTMLElement,name:string|RegExp){
  const summary=within(region).getByText(name,{selector:'summary'});
  const details=summary.closest('details')!;
  if(!details.open)fireEvent.click(summary);
  expect(details.open).toBe(true);
  return details;
}
function openField(name:string,layer?:string){
  const field=layer
    ? within(screen.getByText(layer,{selector:'tbody small'}).closest('tr')!).getByRole('button',{name})
    : button(name);
  fireEvent.click(field);
  return screen.getByRole('dialog',{name});
}
function closeField(){
  click('关闭详情');
  expect(screen.queryByRole('dialog')).toBeNull();
}
function fact(region:HTMLElement,label:string){
  const term=within(region).getAllByText(label,{selector:'dt'}).find(node=>node.closest('details')===region.closest('details'));
  return term?.nextElementSibling?.textContent;
}
function counts(fields:number,distinct:number){
  for(const [label,total] of [['收录平台','1个'],['收录数据字段',fields+'条'],['去重后字段数',distinct+'个']]){
    expect(screen.getByText(label).querySelector('strong')?.textContent).toBe(total);
  }
}

it('总览按最新资料统计出现次数和平台内编号，区分同名图表，历史版及其他来源不计入',async()=>{
  const value=exportCatalog();
  const [first,second]=value.datasets;
  first.widgets.push({id:91002,title:'合成图表',parent_id:null});
  first.model_fields.push({...first.model_fields[0],id:'model-91002-0',widget_id:91002,widget_field_id:97701,
    model_field_id:97702,source_pointer:'/widgets/1/fields/0'});
  // 五条记录、四个不同名称、三个不同编号，按名称去重或每张报表单独去重都会算错。
  second.model_fields=[
    {...first.model_fields[0],id:'model-91003-0',name:'同编号另一名称',widget_id:91003,
      widget_field_id:97703,source_pointer:'/widgets/2/fields/0'},
    {...first.model_fields[1],id:'model-91003-1',name:'合成另一个时间名称',widget_id:91003,
      widget_field_id:97704,source_pointer:'/widgets/2/fields/1'},
  ];
  second.widgets=[{id:91003,title:'合成第三张图',parent_id:null}];
  second.configuration_status='complete_single_response';
  value.coverage.complete_configuration_reports=2;
  value.coverage.named_configuration_occurrences=5;
  vi.mocked(coreRequest).mockResolvedValueOnce(value).mockResolvedValueOnce({...catalog(),catalog_version:'v1'});
  render(<PlatformDictionary/>);await overview();
  expect(button('收录总览').getAttribute('aria-pressed')).toBe('true');
  expect(screen.queryByRole('table',{name:'字段清单'})).toBeNull();
  expect(screen.queryByRole('combobox',{name:'资料版本'})).toBeNull();
  counts(5,3);
  expect(button(/^页面文字\s*3$/)).toBeTruthy();
  expect(button(/^导出列名\s*24$/)).toBeTruthy();
  expect(screen.getByText(/另有 1 个字段没有名称，未计入收录数量/)).toBeTruthy();
  click(/^数据字段\s*5$/);
  const reports=table('报表收录明细');
  expect(reports.getAllByRole('button').map(node=>node.textContent)).toEqual(['合成入口甲','合成入口乙']);
  fireEvent.click(reports.getByRole('button',{name:'合成入口甲'}));
  const names=table().getAllByRole('button',{name:'合成同名'});
  expect(names).toHaveLength(2);
  expect(names[0].closest('tr')?.textContent).toContain('合成图表（1）');
  expect(names[1].closest('tr')?.textContent).toContain('合成图表（2）');
  search('97702');
  expect(table().getByText('合成入口甲 · 合成图表（2）')).toBeTruthy();
  chooseVersion('v1');
  await screen.findByRole('table',{name:'字段清单'});
  expect(version()).toBe('v1');
  click('收录总览');await overview();
  counts(5,3);
  click(/^腾讯有数/);
  expect(table('报表收录明细').getAllByRole('button')).toHaveLength(3);
  expect(version()).toBe('v2');
});

it('同名页面标签和模型记录分开，未知属性不变成已确认类型',async()=>{
  vi.mocked(coreRequest).mockResolvedValue(catalog());render(<PlatformDictionary/>);await showLibrary();
  const pending=openSummary(document.body,'未命名字段（1条）');
  expect(pending.textContent).toContain('97533');
  const evidence=openSummary(document.body,'版本与资料依据');
  expect(evidence.textContent).toMatch(/重复.*唯一指标总数/);
  search('合成同名');
  expect(table().getAllByRole('button',{name:'合成同名'})).toHaveLength(2);
  const page=openField('合成同名','页面文字');
  expect(fact(page,'页面位置')).toContain('页面第 1 项');
  expect(page.textContent).not.toMatch(/平台字段编号|图表内字段编号/);
  expect(fact(openSummary(page,'查看字段依据'),'字段含义')).toBe('待核实');
  closeField();
  const model=openField('合成同名','数据字段');
  expect(fact(model,'平台字段编号')).toBe('97531');
  expect(fact(model,'图表内字段编号')).toBe('97631');
  expect(fact(openSummary(model,'查看字段依据'),'字段含义')).toBe('待核实');
  const technical=openSummary(model,'查看技术信息');
  expect(fact(technical,'取数接口键')).toBe('待核实');
  expect(fact(technical,'物理列 / 类型')).toBe('待核实 / 待核实');
});

it('导出列独立保留原顺序和来源，不冒充页面标签、模型身份或已确认口径',async()=>{
  vi.mocked(coreRequest).mockResolvedValue(exportCatalog());render(<PlatformDictionary/>);await showLibrary();
  const columns=table('导出列名');
  expect(columns.getAllByRole('button').map(node=>node.textContent))
    .toEqual(Array.from({length:24},(_,i)=>i?'合成导出列'+(i+1):'合成同名'));
  expect(screen.getByText('目前只有导出列名，对应的平台字段还需核实')).toBeTruthy();
  const evidence=openSummary(document.body,'版本与资料依据');
  expect(evidence.textContent).toContain('另已核对 24 个导出列名。');
  expect(evidence.textContent).toContain('收录页面文字 3 条、数据字段 2 条。');
  search('合成同名');
  expect(table().getAllByRole('button',{name:'合成同名'})).toHaveLength(3);
  const exported=openField('合成同名','导出列名');
  expect(fact(exported,'报表中的位置')).toBe('合成导出分组');
  expect(fact(exported,'导出表格位置')).toBe('A 列 · 第 1 列');
  expect(fact(exported,'表头核对')).toBe('还没核实整张表的列名和顺序');
  expect(exported.textContent).not.toMatch(/页面位置|平台字段编号|图表内字段编号|物理列|取数接口键/);
  const source=openSummary(exported,'查看字段依据');
  expect(source.textContent).toContain('定义待核实');
  for(const label of ['字段含义','单位','按什么统计','更新频率'])expect(fact(source,label)).toBe('待核实');
  expect(source.textContent).toContain('用户提供的导出表结构 · 2026-12-11');
  expect(source.textContent).toContain('/columns/0');
  expect(within(exported).queryByText('查看官方资料')).toBeNull();
  closeField();
  search('');
  expect(fact(openField('合成导出列24'),'导出表格位置')).toBe('X 列 · 第 24 列');
});

it('仅导出字段可搜索，空导出数组不显示新分组',async()=>{
  const value=exportCatalog();
  value.datasets=value.datasets.map(item=>({...item,ui_fields:[],model_fields:[]}));
  value.coverage.ui_occurrences=0;
  value.coverage.named_configuration_occurrences=0;
  vi.mocked(coreRequest).mockResolvedValueOnce(value).mockResolvedValueOnce({
    ...value,catalog_version:'v1',coverage:{...value.coverage,export_column_occurrences:0},
    datasets:value.datasets.map(item=>({...item,export_fields:[]})),
  });
  render(<PlatformDictionary/>);await showLibrary();
  expect(screen.queryByText(/还没获取这张报表的字段清单/)).toBeNull();
  expect(table('导出列名').getAllByRole('button')).toHaveLength(24);
  search('合成导出列24');
  expect(table().getAllByRole('button',{name:'合成导出列24'})).toHaveLength(1);
  expect(table().getByText('合成入口甲 · 合成导出分组')).toBeTruthy();
  expect(table().queryByText(/合成入口乙|页面文字|数据字段/)).toBeNull();
  expect(screen.queryByText(/没有匹配的字段/)).toBeNull();
  search('');
  chooseVersion('v1');
  await screen.findByText(/还没获取这张报表的字段清单/);
  expect(version()).toBe('v1');
  expect(screen.queryByRole('button',{name:/^导出列名/})).toBeNull();
  expect(screen.queryByRole('table',{name:'导出列名'})).toBeNull();
});

it('旧资料v1缺少导出属性仍可查看并与新增版本切换',async()=>{
  vi.mocked(coreRequest).mockResolvedValueOnce(exportCatalog()).mockResolvedValueOnce({...catalog(),catalog_version:'v1'});
  render(<PlatformDictionary/>);await showLibrary();
  expect(table('导出列名').getByRole('button',{name:'合成导出列24'})).toBeTruthy();
  chooseVersion('v1');
  fireEvent.click(await screen.findByRole('button',{name:/^页面文字/}));
  expect(version()).toBe('v1');
  expect(button('合成已匹配')).toBeTruthy();
  expect(screen.queryByRole('button',{name:/^导出列名/})).toBeNull();
  expect(screen.queryByText(/另已核对.*导出列名/)).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  chooseVersion('v2');
  expect(table('导出列名').getAllByRole('button')).toHaveLength(24);
});

it('相关参考不覆盖定义，已匹配定义和原名明示粒度分别呈现，公告独立展示',async()=>{
  vi.mocked(coreRequest).mockResolvedValue(catalog());render(<PlatformDictionary/>);await showLibrary();
  click(/^页面文字/);
  const related=openField('合成同名');
  const basis=openSummary(related,'查看字段依据');
  expect(fact(basis,'字段含义')).toBe('待核实');
  const reference=openSummary(basis,'相关资料（未作为字段定义） · 合成参考项');
  expect(reference.textContent).toContain('同名口径存在冲突，未自动采用。');
  expect(reference.textContent).toContain('仅供参考，不是本字段定义');
  expect(reference.textContent).toContain('合成来源冲突待核实');
  closeField();
  const matched=openField('合成已匹配');
  expect(fact(matched,'字段含义')).toBe('仅限测试的已匹配定义');
  expect(fact(matched,'按什么统计')).toBe('合成日粒度');
  expect(fact(matched,'单位')).toBe('待核实');
  closeField();
  click(/^数据字段/);
  const explicit=openField('合成时间，30分钟粒度');
  expect(openSummary(explicit,'查看字段依据').textContent).toContain('只核实了原名中写明的统计范围');
  expect(fact(explicit,'按什么统计')).toBe('30分钟');
  expect(fact(explicit,'字段含义')).toBe('待核实');
  closeField();
  const notice=openSummary(document.body,'交易口径公告');
  expect(notice.textContent).toContain('以下是平台公告中的交易口径，未直接用作同名字段的定义。');
  expect(notice.textContent).toContain('仅限测试的独立概念说明');
  expect(notice.textContent).toContain('仅限测试的金额说明');
});

it('按目录切换入口，搜索支持字段编号、定义和无匹配提示，选报表清空搜索',async()=>{
  vi.mocked(coreRequest).mockResolvedValue(catalog());render(<PlatformDictionary/>);await showLibrary();
  click(/^合成栏目乙/);
  expect(screen.queryByRole('button',{name:'合成入口甲'})).toBeNull();
  click('合成入口乙');
  expect(screen.getByRole('heading',{name:'合成入口乙'})).toBeTruthy();
  expect(table().getByRole('button',{name:'合成另一标签'})).toBeTruthy();
  expect(table().queryByRole('button',{name:'合成同名'})).toBeNull();
  click(/^合成栏目甲/);click('合成入口甲');
  expect(screen.queryByRole('heading',{name:'合成入口乙'})).toBeNull();
  search('97531');
  expect(table().getAllByRole('button',{name:'合成同名'})).toHaveLength(1);
  expect(table().queryByText('页面文字')).toBeNull();
  search('仅限测试的已匹配定义');
  expect(table().getByRole('button',{name:'合成已匹配'})).toBeTruthy();
  search('绝不匹配的合成查询');
  expect(screen.getByText(/没有匹配的字段/)).toBeTruthy();
  select('报表目录','synthetic-unavailable');
  expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('');
  expect(screen.getByRole('heading',{name:'合成未配源入口'})).toBeTruthy();
});

it('文章链接带正确编号，配置接口和公告页不伪装官方文档',async()=>{
  vi.mocked(coreRequest).mockResolvedValue(catalog());render(<PlatformDictionary/>);await showLibrary();
  const evidence=openSummary(document.body,'版本与资料依据');
  expect(evidence.textContent).toContain('a'.repeat(64));
  const links=within(evidence).getAllByText('查看官方资料',{selector:'a'}).map(node=>node.getAttribute('href'));
  expect(new Set(links)).toEqual(new Set(['https://youshu.tencent.com/portal-web/help.html?p=526','https://mp.zhls.qq.com/youshu-docs/manual/youshu/metrics.html']));
  expect(links.some(link=>link?.includes('/server/api/widget/list')||link?.includes('/dc/auto/report/page'))).toBe(false);
  expect(within(openSummary(document.body,'交易口径公告')).queryByText('查看官方资料')).toBeNull();
});

it('未配源入口保留缺口，不冒充平台没有字段',async()=>{
  vi.mocked(coreRequest).mockResolvedValue(catalog());render(<PlatformDictionary/>);await showLibrary();
  click('合成未配源入口');
  const gaps=openSummary(document.body,'待核实范围');
  expect(gaps.textContent).toContain('这张报表还没设置数据来源。暂时没读到字段，不能据此判断报表里没有字段。');
  expect(gaps.textContent).toContain('合成资料完整性待核实');
  expect(screen.getByText('这张报表还没设置数据来源，暂时无法核对字段。')).toBeTruthy();
  expect(screen.queryByText('没有字段')).toBeNull();
});

it.each([401,403])('权限失败%s不冒充空目录，手动读取可恢复',async status=>{
  vi.mocked(coreRequest).mockRejectedValueOnce(new ApiError(status,'PERMISSION_DENIED')).mockResolvedValueOnce(catalog());
  render(<PlatformDictionary/>);
  expect((await screen.findByRole('alert')).textContent).toContain('没有查看平台数据字典的权限');
  expect(screen.queryByText(/还没获取这张报表的字段清单/)).toBeNull();
  expect(screen.queryByRole('button',{name:'平台字段库'})).toBeNull();
  click('重新读取');await showLibrary();
  expect(table().getByText('97531')).toBeTruthy();
});
it('不兼容格式拒绝展示，重读正确格式可恢复',async()=>{
  vi.mocked(coreRequest).mockResolvedValueOnce({...catalog(),schema_version:1}).mockResolvedValueOnce(catalog());
  render(<PlatformDictionary/>);expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.queryByText('收录数据字段')).toBeNull();
  click('重新读取');await overview();counts(2,2);
});
it('版本失败清除旧内容，重试保持所选版本',async()=>{
  vi.mocked(coreRequest).mockResolvedValueOnce(catalog()).mockRejectedValueOnce(new ApiError(503,'DEPENDENCY_UNAVAILABLE')).mockResolvedValueOnce({...catalog(),catalog_version:'v1'});
  render(<PlatformDictionary/>);await showLibrary();click(/^页面文字/);
  expect(button('合成已匹配')).toBeTruthy();
  chooseVersion('v1');
  await screen.findByRole('alert');
  expect(screen.queryByRole('button',{name:'合成已匹配'})).toBeNull();
  expect(screen.queryByRole('table')).toBeNull();
  click('重新读取');await screen.findByRole('table',{name:'字段清单'});
  expect(version()).toBe('v1');
  expect(vi.mocked(coreRequest).mock.calls[2][0]).toBe(readLatest+'&version=v1');
});
it('版本切换重置筛选，迟到旧请求不能覆盖当前版本',async()=>{
  let resolveOld!:(value:ReturnType<typeof catalog>)=>void;
  const pending=new Promise<ReturnType<typeof catalog>>(resolve=>{resolveOld=resolve;});
  vi.mocked(coreRequest).mockResolvedValueOnce(catalog()).mockReturnValueOnce(pending);
  render(<PlatformDictionary/>);await showLibrary();
  search('97531');expect(button('合成同名')).toBeTruthy();
  chooseVersion('v1');
  expect(screen.queryByRole('button',{name:'合成同名'})).toBeNull();
  expect(screen.queryByRole('table')).toBeNull();
  chooseVersion('v2');
  expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('');
  await act(async()=>{resolveOld({...catalog(),catalog_version:'v1',datasets:[]});});
  expect(version()).toBe('v2');
  expect(screen.getByRole('heading',{name:'合成入口甲'})).toBeTruthy();
  expect(table().getAllByRole('button')).toHaveLength(2);
  expect(vi.mocked(coreRequest).mock.calls.map(([url])=>url)).toEqual([readLatest,readLatest+'&version=v1']);
});

it('详情按需核实同位置记录，历史请求失败可重试，不能仅凭同名或相同模型编号判定收录',async()=>{
  const old=catalog();
  old.catalog_version='v1';
  old.datasets[0].model_fields[0].widget_field_id=98888;
  vi.mocked(coreRequest).mockResolvedValueOnce(catalog()).mockRejectedValueOnce(new ApiError(503,'DEPENDENCY_UNAVAILABLE')).mockResolvedValueOnce(old);
  render(<PlatformDictionary/>);await showLibrary();
  const model=openField('合成同名');
  expect(coreRequest).toHaveBeenCalledTimes(1);
  const history=openSummary(model,'查看各版本收录情况');
  expect((await within(history).findByRole('alert')).textContent).toContain('未能读取这个版本，请重试。');
  click('重新读取第 1 版');
  await within(history).findByText(/这个位置没有收录该字段/);
  expect(history.textContent).toContain('第 2 版 （当前查看） · 该位置已收录');
  expect(vi.mocked(coreRequest).mock.calls.slice(1).map(([url])=>url)).toEqual([readLatest+'&version=v1',readLatest+'&version=v1']);
});
it('读取历史时权限失效，关闭详情并清空资料与品牌示例',async()=>{
  vi.mocked(coreRequest).mockResolvedValueOnce(catalog()).mockRejectedValueOnce(new ApiError(403,'PERMISSION_DENIED'));
  render(<PlatformDictionary/>);await showLibrary();
  openSummary(openField('合成同名'),'查看各版本收录情况');
  expect((await screen.findByRole('alert')).textContent).toContain('没有查看平台数据字典的权限');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByRole('table')).toBeNull();
  expect(screen.queryByRole('button',{name:'品牌字段设置'})).toBeNull();
});
it('关闭详情会取消历史核对，已经取消的权限响应不能清空新页面',async()=>{
  let rejectOld!:(error:ApiError)=>void;
  const pending=new Promise<never>((_,reject)=>{rejectOld=reject;});
  vi.mocked(coreRequest).mockResolvedValueOnce(catalog()).mockReturnValueOnce(pending);
  render(<PlatformDictionary/>);await showLibrary();
  const history=openSummary(openField('合成同名'),'查看各版本收录情况');
  await within(history).findByRole('status');
  const signal=vi.mocked(coreRequest).mock.calls[1][1]?.signal;
  expect(signal?.aborted).toBe(false);
  closeField();
  expect(signal?.aborted).toBe(true);
  click('收录总览');
  await act(async()=>{rejectOld(new ApiError(403,'PERMISSION_DENIED'));});
  expect(screen.queryByRole('alert')).toBeNull();
  counts(2,2);
});

it('管理员链接清除品牌条件，普通员工被页面拒绝',async()=>{
  const entries=adminTools(new URLSearchParams('brand_id=synthetic-brand&window=7d')).filter(item=>item.label==='数据字典');
  expect(entries.map(item=>item.path)).toEqual(['/admin/cockpit/dictionary']);
  render(<MemoryRouter><StationCockpit user={{employee_id:'synthetic-employee',is_superadmin:false} as CoreEmployee}/></MemoryRouter>);
  expect(screen.getByRole('alert').textContent).toContain('无系统管理权限');
  await waitFor(()=>expect(coreRequest).not.toHaveBeenCalled());
});
it('管理员旧地址带品牌时只请求平台字典，不加载品牌',async()=>{
  vi.mocked(coreRequest).mockResolvedValue(catalog());
  render(<MemoryRouter initialEntries={['/admin/cockpit/dictionary?brand_id=synthetic-old']}><Routes><Route path="/admin/cockpit/:section" element={<StationCockpit user={{employee_id:'synthetic-admin',name:'合成管理员',is_superadmin:true} as CoreEmployee}/>}/></Routes></MemoryRouter>);
  await overview();expect(coreAll).not.toHaveBeenCalled();
  expect(vi.mocked(coreRequest).mock.calls.map(([url])=>url)).toEqual([readLatest]);
  expect(screen.getAllByRole('heading',{level:1,name:'数据字典'})).toHaveLength(1);
  expect(screen.getAllByRole('table')).toEqual([screen.getByRole('table',{name:'品牌字段对照表'})]);
  expect(screen.queryByRole('combobox',{name:'品牌范围'})).toBeNull();
  expect(screen.queryByRole('combobox',{name:'时间范围'})).toBeNull();
  expect(document.title).toBe('数据字典 · 管理中心');
});

it('整表结构核对后展示图表、原文及冲突，口径原文不成为字段定义',async()=>{
  vi.mocked(coreRequest).mockResolvedValue(channelCatalog());render(<PlatformDictionary/>);await showLibrary();
  expect(screen.getByRole('heading',{name:'渠道分析'})).toBeTruthy();
  const exported=openField('合成同名');
  expect(fact(exported,'表头核对')).toBe('列名和顺序一致');
  expect(fact(exported,'图表编号')).toBe('501');
  const source=openSummary(exported,'查看字段依据');
  expect(source.textContent).toContain('对应图表：合成已核组件（501）');
  expect(fact(source,'字段含义')).toBe('待核实');
  expect(exported.textContent).not.toContain('同名说明：');
  closeField();
  const uv=openField('UV');
  expect(fact(uv,'导出表格位置')).toBe('B 列 · 第 2 列');
  expect(fact(uv,'平台字段编号')).toBe('80001');
  expect(fact(uv,'依据')).toBe('导出表格、平台字段清单');
  expect(uv.textContent).toContain('各渠道 UV 相加不能作为全店访客数');
  closeField();
  const note=openSummary(document.body,'报表口径原文（图表501）');
  expect(note.textContent).toContain('以下是报表原文，仅供参考，未直接用作同名字段的定义。');
  expect(note.textContent).toContain('原文同名说明存在不同计算表达，未自动选用。');
  expect(note.textContent).toContain('同名说明：表达甲');
  expect(note.textContent).toContain('同名说明：表达乙');
  expect(note.textContent).toContain('/notes/0/note');
  search('合成说明');
  expect(openSummary(document.body,'渠道分析 · 报表口径原文（图表501）').textContent).toContain('合成说明：按单日统计');
  expect(screen.queryByText(/没有匹配的字段/)).toBeNull();
});
it('任一列顺序不一致时，同名 UV 也不得自动附上平台字段编号或关联示例',async()=>{
  const value=channelCatalog();
  value.datasets[1].model_fields[23].position=22;
  vi.mocked(coreRequest).mockResolvedValue(value);render(<PlatformDictionary/>);await overview();
  expect(table('品牌字段对照表').queryByText('渠道访客数')).toBeNull();
  click('平台字段库');
  const uv=openField('UV');
  expect(fact(uv,'表头核对')).toBe('还没核实整张表的列名和顺序');
  expect(uv.textContent).not.toContain('平台字段编号');
});

it('品牌复制后相互独立，不覆盖已有设置，刷新恢复原始示例且不读写真实品牌',async()=>{
  vi.mocked(coreRequest).mockResolvedValue(channelCatalog());
  const view=render(<PlatformDictionary/>);await overview();
  counts(24,24);
  expect(table('品牌字段对照表').getByRole('button',{name:'渠道访客数'})).toBeTruthy();
  const brand=()=> (screen.getByRole('combobox',{name:'当前品牌'}) as HTMLSelectElement).value;
  const nameInput=()=>screen.getByRole('textbox',{name:'品牌字段名（必填）'}) as HTMLInputElement;
  const ruleInput=()=>screen.getByRole('textbox',{name:'计算方法（仅作说明）'}) as HTMLInputElement;
  click('品牌字段设置');
  expect(brand()).toBe('示例品牌甲');
  expect(screen.getByText('仅在本页演示，刷新后恢复示例')).toBeTruthy();
  openField('UV');
  expect(nameInput().value).toBe('渠道访客数');
  click('复制到其他品牌');
  const confirmation=screen.getByRole('dialog');
  expect(fact(confirmation,'复制自')).toBe('示例品牌甲');
  expect(fact(confirmation,'复制到')).toBe('示例品牌乙');
  click('确认复制');
  expect(brand()).toBe('示例品牌乙');
  expect(screen.getByText('已复制到示例品牌乙，两边可以独立修改。')).toBeTruthy();
  select('当前品牌','示例品牌甲');
  openField('UV');
  fireEvent.change(nameInput(),{target:{value:'甲单独使用的名称'}});
  fireEvent.change(ruleInput(),{target:{value:'1 + 2'}});
  expect((button('复制到其他品牌') as HTMLButtonElement).disabled).toBe(true);
  click('保存设置');
  expect(screen.getByText('本页已保存「甲单独使用的名称」版本 2')).toBeTruthy();
  openField('UV');
  expect(ruleInput().value).toBe('1 + 2');
  expect(openSummary(document.body,/修改记录 · 2/).textContent).toContain('渠道访客数');
  click('复制到其他品牌');
  expect(screen.getByRole('alert').textContent).toContain('示例品牌乙已经设置过这个字段，原有设置已保留');
  expect(screen.queryByRole('button',{name:'确认复制'})).toBeNull();
  click('取消');closeField();
  select('当前品牌','示例品牌乙');
  const target=openField('UV');
  expect(fact(target,'当前设置')).toBe('版本 1');
  expect(nameInput().value).toBe('渠道访客数');
  expect(ruleInput().value).toBe('沿用各渠道的原始人数');
  expect(target.textContent).toContain('复制自示例品牌甲 · 版本 1');
  fireEvent.change(nameInput(),{target:{value:'不保存此修改'}});
  click('关闭详情');click('放弃修改');
  click('收录总览');
  counts(24,24);
  expect(screen.getByText('1 条平台字段记录 · 2 项品牌设置')).toBeTruthy();
  expect(table('品牌字段对照表').getByRole('button',{name:'甲单独使用的名称'})).toBeTruthy();
  expect(table('品牌字段对照表').getByRole('button',{name:'渠道访客数'})).toBeTruthy();
  view.unmount();
  render(<PlatformDictionary/>);await overview();
  expect(screen.getByText('1 条平台字段记录 · 1 项品牌设置')).toBeTruthy();
  expect(table('品牌字段对照表').queryByText('甲单独使用的名称')).toBeNull();
  expect(table('品牌字段对照表').getByRole('button',{name:'渠道访客数'})).toBeTruthy();
  expect(button(/^示例品牌乙/).textContent).toContain('尚未设置');
  expect(coreAll).not.toHaveBeenCalled();
  expect(vi.mocked(coreRequest).mock.calls.map(([url])=>url)).toEqual([readLatest,readLatest]);
});
