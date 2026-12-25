export type ModuleId = 'P1' | 'P2' | 'P3' | 'P4';
export interface Page<T> { items: T[]; next_cursor: string | null }
export interface Pagination { limit?: number; cursor?: string }
export interface Employee {
  employee_id: string; name: string; status: 'ACTIVE' | 'INACTIVE'; is_superadmin: boolean; revision: number;
}
export type SessionEmployee = Readonly<Employee & { status: 'ACTIVE' }>;
export interface Brand {
  brand_id: string; name: string; status: 'ACTIVE'; revision: number;
  display_name: string; access_epoch: number; aliases: string[]; official_name: string | null;
}
export interface Application {
  application_id: string; module_id: ModuleId; name: string; actions: string[]; active: boolean; revision: number;
}
export interface Permission { module_id: ModuleId; application_id: string; action: string }
export type PermissionScope = {brand_id: string} & (
  {module_id?: ModuleId; application_id?: never} | {module_id: ModuleId; application_id: string}
);
export interface Permissions {
  employee_id: string; brand_id: string; authorization_revision: number; permissions: Permission[];
}
export interface Role { role_id: string; name: string; permissions: Permission[]; revision: number }
export interface Opening {
  brand_id: string; application_id: string; module_id: ModuleId; application_active: boolean;
  configured: boolean; enabled: boolean | null; revision: number | null; brand_access_epoch: number;
}
export interface BrandMembership {
  employee_id: string; brand_id: string; configured: boolean; active: boolean | null;
  brand_epoch: number | null; current_brand_access_epoch: number; effective: boolean; revision: number | null;
}
export interface ModuleMembership extends BrandMembership { module_id: ModuleId }
export interface Grant {
  employee_id: string; brand_id: string; grant_id: string; module_id: ModuleId; application_id: string;
  role_id: string | null; actions: string[] | null; starts_at: string | null; expires_at: string | null;
  status: string; reason: string; granted_by: string; revision: number;
}

export type TaskFilter = {
  q?: string; brand_id?: string; application_id?: string; module_id?: ModuleId;
  status?: 'scheduled' | 'pending' | 'running' | 'waiting' | 'completed' | 'failed' | 'unknown' |
    'cancelling' | 'cancelled' | 'expired';
} & ({cursor?: never; include_counts?: boolean} | {cursor: string; include_counts?: false});
export interface Task {
  execution_id: string; task_id: string; brand_id: string; application_id: string;
  state: string; created_at: string; display_name?: string; scheduled_for?: string;
}
export interface TaskPage extends Page<Task> {
  source: 'core_executions'; counts?: Record<'all' | 'pending' | 'running' | 'waiting' | 'failed', number>;
}
export interface TaskDetail extends Task {
  module_id: ModuleId; error_code: string | null; source_state: 'AVAILABLE' | 'NOT_CONNECTED' | 'UNAVAILABLE';
  business_state: 'COMPLETED' | 'FAILED' | 'UNKNOWN'; evidence_ref: string | null;
  receipt: {operation_id: string; state: string} | null;
}
export interface TaskName { execution_id: string; display_name: string; revision: number }
export interface Upload {
  file: File; brand_id: string; application_id: string; module_id: ModuleId;
  task_id?: string; previous_file_id?: string;
}
export interface FileMetadata {
  file_id: string; brand_id: string; module_id: ModuleId; application_id: string; task_id: string | null;
  original_name: string; mime_type: string; size: number; sha256: string; version: number; created_at: string;
}
export interface Download { file_id: string; brand_id: string; reason: string }
export interface AuditEvent {
  receipt_id: string; source_application: string; event_id: string; actor_id: string;
  brand_id: string; application_id: string; action: string; status: string; category: string;
  details: Record<string, unknown> | null; occurred_at: string; received_at: string;
}
export type AuditFilter = Pagination & {brand_id?: string; actor_id?: string; application_id?: string} & (
  {occurred_from?: never; occurred_to?: never; status?: never} |
  {occurred_from: string; occurred_to: string; status?: 'success' | 'failed' | 'cancelled' | 'partial'}
);

export type DeliveryStatus = 'PENDING' | 'CLAIMED' | 'ACCEPTED' | 'REJECTED' | 'UNKNOWN' | 'CANCELLED' | 'SUPPRESSED';
export interface TaskNotification {
  notification_id: string; execution_id: string; recipient_id: string; trigger: 'REMINDER'; event_revision: 0;
  revision: number; enabled: boolean; remind_at: string; immediate: boolean; status: DeliveryStatus;
  include_result?: true; additional_recipient_ids?: string[]; message_id?: string;
}
export interface Delivery {
  notification_id: string; trigger: string; recipient_name: string; status: DeliveryStatus | 'AWAITING' | 'ADVANCE_PENDING';
  revision: number; updated_at: string; message_id?: string;
}
export interface SelfDirectory {
  state: 'AVAILABLE' | 'NOT_CONNECTED' | 'UNAVAILABLE'; reason?: string;
  items: {recipient_id: string; display_name: string}[]; has_more: false;
}
export type Confirmation = 'OBJECT_VERIFIED' | 'OUTCOME_ACKNOWLEDGED';
export interface Receipt {
  operation_id: string; operation_type: string; state: 'PENDING' | 'UNKNOWN' | 'COMMITTED' | 'NOT_APPLIED';
  acknowledgement_state: 'ACKNOWLEDGED' | 'UNACKNOWLEDGED'; acknowledgement_mode: Confirmation | null;
  available_acknowledgement_mode: Confirmation | null; acknowledgement_reason: string | null;
  acknowledged_at: string | null; acknowledged_by: string | null; created_at: string; updated_at: string;
  error_code?: string;
  result_ref?: {type: string; id: string; employee_id?: string; execution_id?: string;
    brand_id?: string; module_id?: ModuleId; application_id?: string; version?: number; revision?: number};
}
export interface WriteKeys { idempotencyKey: string; operationId: string }
export class CoreError extends Error {
  constructor(status: number, code: string, outcome?: 'UNKNOWN' | 'NOT_APPLIED', requestId?: string, retryable?: boolean);
  readonly status: number;
  readonly code: string;
  readonly outcome: 'UNKNOWN' | 'NOT_APPLIED';
  readonly requestId: string;
  readonly retryable: boolean;
}
export interface CoreClient {
  readonly employee: SessionEmployee;
  me(signal?: AbortSignal): Promise<SessionEmployee>;
  brands(filters?: Pagination & {q?: string}, signal?: AbortSignal): Promise<Page<Brand>>;
  applications(filters: Pagination & {brand_id: string}, signal?: AbortSignal): Promise<Page<Application>>;
  permissions(scope: PermissionScope, signal?: AbortSignal): Promise<Permissions>;
  employees(filters?: Pagination, signal?: AbortSignal): Promise<Page<Employee>>;
  roles(filters?: Pagination & {brand_id?: string; module_id?: ModuleId}, signal?: AbortSignal): Promise<Page<Role>>;
  openings(brandId: string, filters?: Pagination & {module_id?: ModuleId; application_id?: string}, signal?: AbortSignal): Promise<Page<Opening>>;
  brandMembership(employeeId: string, brandId: string, signal?: AbortSignal): Promise<BrandMembership>;
  moduleMemberships(employeeId: string, brandId: string, filters?: Pagination & {module_id?: ModuleId}, signal?: AbortSignal): Promise<Page<ModuleMembership>>;
  grants(employeeId: string, brandId: string, filters?: Pagination, signal?: AbortSignal): Promise<Page<Grant>>;
  tasks(filters?: TaskFilter, signal?: AbortSignal): Promise<TaskPage>;
  task(executionId: string, signal?: AbortSignal): Promise<TaskDetail>;
  taskName(executionId: string, signal?: AbortSignal): Promise<TaskName>;
  renameTask(executionId: string, displayName: string, keys: WriteKeys, signal?: AbortSignal): Promise<TaskName>;
  fileMetadata(fileId: string, brandId: string, signal?: AbortSignal): Promise<FileMetadata>;
  uploadFile(input: Upload, keys: {idempotencyKey: string; operationId?: string}, signal?: AbortSignal): Promise<FileMetadata>;
  downloadFile(input: Download, keys: {idempotencyKey: string; operationId?: never}, signal?: AbortSignal): Promise<Blob>;
  auditEvents(filters?: AuditFilter, signal?: AbortSignal): Promise<Page<AuditEvent>>;
  notificationSelf(scope: {brand_id: string; application_id: string}, signal?: AbortSignal): Promise<SelfDirectory>;
  notification(executionId: string, signal?: AbortSignal): Promise<TaskNotification>;
  notificationHistory(executionId: string, signal?: AbortSignal): Promise<Delivery[]>;
  setSelfReminder(executionId: string, options: {remind_at?: string}, keys: WriteKeys, signal?: AbortSignal): Promise<TaskNotification>;
  operations(filters?: Pagination & {view?: 'recent'}, signal?: AbortSignal): Promise<Page<Receipt>>;
  operation(operationId: string, signal?: AbortSignal): Promise<Receipt>;
}
export function createCoreClient(signal?: AbortSignal): Promise<CoreClient>;
