export type TemplateScope = 'personal' | 'company';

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
  preset?: {sheet:string};
};

export const workflowTemplateEndpoint = '/me/workflow-templates';
