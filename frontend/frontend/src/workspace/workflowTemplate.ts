import {anfApplication,anfCanonical,normalizeAnfParameters,type AnfParameters} from '../api/anfReview';

export type TemplateScope = 'personal' | 'company';
export type AnfReviewPreset={kind:'af-hco-review';schema_version:1;parameters:AnfParameters;
  column_headers:{sheet_name:string;column_index:number;label:string}[]};
export type AnfTemplateDraft={employee_id:string;brand_id:string;application_id:typeof anfApplication;name:string;preset:AnfReviewPreset};
export function isAnfReviewPreset(value:unknown):value is AnfReviewPreset {
  try{
    if(!value||typeof value!=='object'||Array.isArray(value))return false;
    const preset=value as AnfReviewPreset;
    if(Object.keys(preset).sort().join(',')!=='column_headers,kind,parameters,schema_version'||preset.kind!=='af-hco-review'||preset.schema_version!==1||
      new TextEncoder().encode(JSON.stringify(preset)).length>64*1024||!Array.isArray(preset.column_headers))return false;
    const parameters=normalizeAnfParameters(preset.parameters);
    const columns=parameters.filters.flatMap(filter=>filter.columns.map(column=>({sheet:filter.sheet_name,index:column.column_index})));
    if(columns.length!==preset.column_headers.length)return false;
    const seen=new Set<string>();
    return preset.column_headers.every(header=>{
      if(!header||typeof header!=='object'||Object.keys(header).sort().join(',')!=='column_index,label,sheet_name'||
        typeof header.label!=='string'||!header.label.trim()||[...header.label].length>256||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(header.label)||
        !columns.some(column=>column.sheet===header.sheet_name&&column.index===header.column_index))return false;
      const key=anfCanonical([header.sheet_name,header.column_index]);if(seen.has(key))return false;seen.add(key);return true;
    });
  }catch{return false;}
}

export type WorkflowTemplate = {
  template_id: string;
  scope: TemplateScope;
  brand_id: string;
  module_id: string;
  application_id: string;
  name: string;
  description: string;
  archived: boolean;
  can_use: boolean;
  revision: number;
  preset?: {sheet:string}|AnfReviewPreset;
};

export const workflowTemplateEndpoint = '/me/workflow-templates';
