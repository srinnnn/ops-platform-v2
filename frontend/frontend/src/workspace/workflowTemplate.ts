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
  preset?: unknown;
};

export const workflowTemplateEndpoint = '/me/workflow-templates';

// Application-specific settings are opaque here. Never drop them and reuse the record as a plain template.
export function isPlainTemplate(template: WorkflowTemplate) {
  return template.preset === undefined && template.archived === false &&
    (template.scope === 'personal' || template.scope === 'company');
}
