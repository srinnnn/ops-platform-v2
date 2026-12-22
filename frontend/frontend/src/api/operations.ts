import { ApiError, coreList, coreRequest, type CorePage } from './core';
import {readIdentity} from './feishuIdentity';
import {readDeliveryHistory} from './taskNotificationHistory';

export type AcknowledgementMode = 'OBJECT_VERIFIED' | 'OUTCOME_ACKNOWLEDGED';
type OperationState = 'PENDING' | 'UNKNOWN' | 'COMMITTED' | 'NOT_APPLIED';
type Reference = {
    type: 'employee' | 'brand' | 'application' | 'role' | 'grant' | 'file' | 'task-notification' | 'execution-display-name' | 'platform-validation-task' | 'employee-device-binding' | 'feishu-identity';
    id: string;
    employee_id?: string;
    execution_id?: string;
    brand_id?: string;
    module_id?: string;
    application_id?: string;
    revision?: number;
    version?: number;
};
export interface OperationReceipt {
    operation_id: string;
    operation_type: string;
    state: OperationState;
    acknowledgement_state: 'ACKNOWLEDGED' | 'UNACKNOWLEDGED';
    acknowledgement_mode: AcknowledgementMode | null;
    available_acknowledgement_mode: AcknowledgementMode | null;
    acknowledgement_reason: string | null;
    acknowledged_at: string | null;
    acknowledged_by: string | null;
    created_at: string;
    updated_at: string;
    result_ref?: Reference;
}

export const operationReceiptsChanged = 'portal-operation-receipts-changed';
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const id = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const validID = (value: unknown): value is string => typeof value === 'string' && id.test(value);
const positive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const mode = (value: unknown): value is AcknowledgementMode => value === 'OBJECT_VERIFIED' || value === 'OUTCOME_ACKNOWLEDGED';
const enc = encodeURIComponent;
const invalid = () => new ApiError(200, 'INVALID_RESPONSE');
const date = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value));

export function operationReceiptsEnabled() {
    return import.meta.env.VITE_CORE_OPERATION_RECEIPTS === 'true';
}

export function operationReceiptUploadsEnabled() {
    return operationReceiptsEnabled() && import.meta.env.VITE_CORE_OPERATION_RECEIPT_UPLOADS === 'true';
}

export function operationUploadFilename(name: string) {
    return name.replaceAll('%', '%25');
}

export function receiptOccupiesGate(row: OperationReceipt) {
    return row.state === 'PENDING' || row.state === 'UNKNOWN' ||
        row.state === 'COMMITTED' && row.acknowledgement_state !== 'ACKNOWLEDGED';
}

function receipt(value: unknown, actor: string): OperationReceipt {
    const row = value as Partial<OperationReceipt> | null;
    if (!row || typeof row.operation_id !== 'string' || !uuid.test(row.operation_id) ||
        typeof row.operation_type !== 'string' || !['PENDING', 'UNKNOWN', 'COMMITTED', 'NOT_APPLIED'].includes(row.state || '') ||
        !date(row.created_at) || !date(row.updated_at)) throw invalid();
    const available = row.available_acknowledgement_mode;
    if (row.acknowledgement_state === 'ACKNOWLEDGED') {
        if (!mode(row.acknowledgement_mode) || !date(row.acknowledged_at) || row.acknowledged_by !== actor ||
            typeof row.acknowledgement_reason !== 'string' || available !== null ||
            row.state !== 'COMMITTED' && row.state !== 'NOT_APPLIED') throw invalid();
    } else if (row.acknowledgement_state === 'UNACKNOWLEDGED') {
        if (row.acknowledgement_mode !== null || row.acknowledged_at !== null || row.acknowledged_by !== null ||
            row.acknowledgement_reason !== null || available !== null && !mode(available)) throw invalid();
    } else throw invalid();
    if (available === 'OBJECT_VERIFIED' && (row.state !== 'COMMITTED' || !row.result_ref) ||
        available === 'OUTCOME_ACKNOWLEDGED' && (row.result_ref || row.state !== 'COMMITTED' && row.state !== 'NOT_APPLIED')) throw invalid();
    return row as OperationReceipt;
}

export async function listOperations(actor: string, view: 'open' | 'recent', cursor: string | null, signal?: AbortSignal): Promise<CorePage<OperationReceipt>> {
    const query = new URLSearchParams();
    if (view === 'recent') query.set('view', 'recent');
    if (cursor) query.set('cursor', cursor);
    const page = await coreList<unknown>(`/operations${query.size ? '?' + query : ''}`, signal);
    if (page.next_cursor !== null && (!page.next_cursor || page.next_cursor === cursor)) throw invalid();
    return { items: page.items.map(row => receipt(row, actor)), next_cursor: page.next_cursor };
}

export async function openOperations(actor: string, signal: AbortSignal) {
    const rows: OperationReceipt[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    for (let i = 0; i < 100; i++) {
        const page = await listOperations(actor, 'open', cursor, signal);
        rows.push(...page.items);
        cursor = page.next_cursor;
        if (cursor === null) return rows;
        if (seen.has(cursor)) throw invalid();
        seen.add(cursor);
    }
    throw invalid();
}

export async function getOperation(actor: string, operationId: string, signal?: AbortSignal) {
    if (!uuid.test(operationId)) throw invalid();
    const row = receipt(await coreRequest<unknown>(`/operations/${enc(operationId)}`, { signal }), actor);
    if (row.operation_id !== operationId) throw invalid();
    return row;
}

type Row = Record<string, unknown>;

async function findObject(path: string, matches: (row: Row) => boolean, signal: AbortSignal) {
    const seen = new Set<string>();
    let cursor: string | null = null;
    for (let i = 0; i < 100; i++) {
        const joiner = path.includes('?') ? '&' : '?';
        const page: CorePage<Row> = await coreList<Row>(cursor ? `${path}${joiner}cursor=${enc(cursor)}` : path, signal);
        if (page.items.some(row => !!row && matches(row))) return true;
        cursor = page.next_cursor;
        if (!cursor || seen.has(cursor)) return false;
        seen.add(cursor);
    }
    return false;
}

async function verifyObject(actor: string, row: OperationReceipt, signal: AbortSignal) {
    const ref = row.result_ref;
    if (!ref || !validID(ref.id)) throw new Error('回执缺少有效的对象引用。');
    if(ref.type==='feishu-identity') {
        const revoke=row.operation_type==='employee.feishu.revoke';
        if(positive(ref.revision) && /^[0-9a-f]{64}$/.test(ref.id) && validID(ref.employee_id) &&
          (revoke || row.operation_type==='employee.feishu.recheck')) {
            const identity=await readIdentity(ref.employee_id,signal);
            if(identity.revision>ref.revision || identity.revision===ref.revision && (!revoke || identity.status==='REVOKED'))return;
        }
        throw new Error('员工飞书关联与回执不匹配，请重新核对。');
    }
    if(ref.type==='employee-device-binding'){
        if(ref.employee_id!==actor||row.operation_type!=='employee-device.approve'||!positive(ref.revision))throw new Error('设备连接回执不属于当前员工，确认未提交。');
        const object=await coreRequest<Row>(`/me/device-bindings/${enc(ref.id)}`,{signal});
        if(object?.binding_id===ref.id&&object.employee_id===actor&&positive(object.revision)&&object.revision>=ref.revision)return;
        throw new Error('设备连接记录与回执不匹配，确认未提交。');
    }
    if(ref.type==='platform-validation-task' && ref.employee_id===actor && validID(ref.brand_id) &&
        ref.application_id==='platform-validation' && ref.module_id==='P1' && positive(ref.revision) &&
        ['platform-validation.task.create','platform-validation.task.confirm'].includes(row.operation_type)) {
        const object=await coreRequest<Row>(`/me/platform-validation/tasks/${enc(ref.id)}`,{signal});
        if(object?.execution_id===ref.id && object.employee_id===actor && object.brand_id===ref.brand_id &&
            object.application_id===ref.application_id && object.source_application==='ops-platform-validation' &&
            object.synthetic_acceptance===true && positive(object.revision) && object.revision>=ref.revision)return;
        throw new Error('验收任务或所属范围与回执不匹配，确认未提交。');
    }
    if(ref.type==='task-notification' && validID(ref.execution_id) && ref.employee_id===actor && positive(ref.revision)) {
        if(row.operation_type==='task-notification.retry') {
            const rows=await readDeliveryHistory(ref.execution_id,signal);
            const notification=rows.find(item=>item.notification_id===ref.id);
            if(notification && notification.revision>=ref.revision)return;
            throw new Error('本次重试与发送记录不匹配，请重新核对。');
        }
        const object=await coreRequest<Row>(`/me/executions/${enc(ref.execution_id)}/notifications`,{signal});
        if(object?.notification_id===ref.id && object.execution_id===ref.execution_id &&
            positive(object.revision) && object.revision>=ref.revision) return;
        throw new Error('任务提醒或版本与回执不匹配，确认未提交。');
    }
    if(ref.type==='execution-display-name' && ref.employee_id===actor && positive(ref.revision)) {
        const object=await coreRequest<Row>(`/me/executions/${enc(ref.id)}/display-name`,{signal});
        if(object?.execution_id===ref.id && typeof object.display_name==='string' &&
            positive(object.revision) && object.revision>=ref.revision)return;
        throw new Error('任务名称或版本与回执不匹配，确认未提交。');
    }
    if (ref.type === 'file' && validID(ref.brand_id) && validID(ref.module_id) && validID(ref.application_id) && positive(ref.version)) {
        const object = await coreRequest<Row>(`/files/${enc(ref.id)}/metadata?brand_id=${enc(ref.brand_id)}`, { signal });
        if (object && object.file_id === ref.id && object.brand_id === ref.brand_id && object.module_id === ref.module_id &&
            object.application_id === ref.application_id && object.version === ref.version) return;
    } else if (positive(ref.revision)) {
        const revision = ref.revision;
        const versionMatches = (object: Row) => positive(object.revision) && object.revision >= revision;
        if (ref.type === 'employee' && row.operation_type === 'employee.superadmin.update' && ref.id === actor) {
            const self = await coreRequest<Row>('/me', { signal });
            if (self && self.employee_id === actor && self.status === 'ACTIVE' && typeof self.is_superadmin === 'boolean' && versionMatches(self)) return;
        } else {
            const targets = {
                employee: ['/employees', 'employee_id'],
                brand: ['/admin/brands', 'brand_id'],
                application: ['/applications', 'application_id'],
                role: ['/roles', 'role_id'],
            } as const;
            if (ref.type === 'grant' && validID(ref.employee_id) && validID(ref.brand_id) && validID(ref.module_id) && validID(ref.application_id)) {
                if (await findObject(`/employees/${enc(ref.employee_id)}/grants?brand_id=${enc(ref.brand_id)}`,
                    object => object.grant_id === ref.id && object.employee_id === ref.employee_id && object.brand_id === ref.brand_id &&
                        object.module_id === ref.module_id && object.application_id === ref.application_id && versionMatches(object) &&
                        (object.revision !== revision || object.status === (row.operation_type === 'employee.grant.revoke' ? 'REVOKED' : 'ACTIVE')), signal)) return;
            } else if (ref.type !== 'file' && ref.type !== 'grant' && ref.type !== 'task-notification' && ref.type !== 'execution-display-name' && ref.type !== 'platform-validation-task' && Object.hasOwn(targets, ref.type)) {
                const [path, key] = targets[ref.type];
                if (await findObject(path, object => object[key] === ref.id && versionMatches(object) &&
                    (ref.type !== 'application' || object.module_id === ref.module_id), signal)) return;
            }
        }
    }
    throw new Error('业务对象或版本与回执不匹配，确认未提交。');
}

export async function confirmOperation(actor: string, operationId: string, selectedMode: AcknowledgementMode, signal: AbortSignal, beforeWrite?:()=>void|Promise<void>) {
    const current = await getOperation(actor, operationId, signal);
    if (current.acknowledgement_state === 'ACKNOWLEDGED') return current;
    if (current.available_acknowledgement_mode !== selectedMode) {
        throw new Error('当前状态已变化，请重新读取可用的核验操作。');
    }
    if (selectedMode === 'OBJECT_VERIFIED') await verifyObject(actor, current, signal);
    if (beforeWrite) await beforeWrite();
    signal.throwIfAborted();
    const confirmed = receipt(await coreRequest<unknown>(`/operations/${enc(operationId)}/acknowledgement`, {
        method: 'PUT', body: { mode: selectedMode }, signal,
    }), actor);
    if (confirmed.operation_id !== operationId || confirmed.acknowledgement_state !== 'ACKNOWLEDGED' ||
        confirmed.acknowledgement_mode !== selectedMode) throw invalid();
    return confirmed;
}
