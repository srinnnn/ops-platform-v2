import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { coreAll, coreRequest } from '../api/core';
import {identityPath,isIdentity,readIdentity} from '../api/feishuIdentity';
import { isModule, membershipWriteTarget, verifyMembership, type ModuleId } from '../api/management';
import { verifyUacRegistration } from '../api/employeeUac';
import { getOperation, openOperations, operationReceiptUploadsEnabled, operationReceiptsChanged, operationReceiptsEnabled, receiptOccupiesGate } from '../api/operations';
import { useAuth } from '../auth/AuthProvider.jsx';

type Receipt = Record<string, unknown>;
type Readback = (receipt: Receipt) => Promise<void> | void;
export type Failure = Error & { status?: number; code?: string; outcome?: string; requestId?: string };

export function message(error: Failure) {
    return `${error.status === 409 ? '记录发生冲突，请重新读取并核对，输入已保留。 ' : ''}${error.message || '请求失败'}${error.code ? ' · ' + error.code : ''}${error.requestId ? ' · 请求 ' + error.requestId : ''}`;
}

function mutationError(type: OperationType, error: Error) {
    if (type === 'employee-uac' && (error as Failure).code === 'REVISION_CONFLICT') {
        const requestId = (error as Failure).requestId;
        return `登录名可能已被占用，或员工记录已更新。输入已保留，请重新读取列表后核对。${requestId ? ' · 请求 ' + requestId : ''}`;
    }
    return message(error);
}

export function isUnknown(error: unknown) {
    return (error as Failure | null)?.outcome !== 'NOT_APPLIED';
}

const catalogs = {
    employees: { path: '/employees', id: 'employee_id' },
    'employee-uac': { path: '/employees', id: 'employee_id' },
    brands: { path: '/admin/brands', id: 'brand_id' },
    applications: { path: '/applications', id: 'application_id' },
    roles: { path: '/roles', id: 'role_id' },
} as const;
type Catalog = keyof typeof catalogs;
type OperationType = Catalog | 'grants' | 'file-upload' | 'download-authorization' | 'membership' | 'feishu-identity';
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const isId = (value: unknown): value is string => typeof value === 'string' && idPattern.test(value);
const isRevision = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
const isCatalog = (value: unknown): value is Catalog => typeof value === 'string' && Object.hasOwn(catalogs, value);
const isType = (value: unknown): value is OperationType => isCatalog(value) || value === 'grants' || value === 'file-upload' || value === 'download-authorization' || value === 'membership' || value === 'feishu-identity';

type Target = { id: string; version: number; employeeId?: string; brandId?: string; moduleId?: ModuleId; epoch?: number };
type StoredOperation = { key: string; type: OperationType; phase: 'unverified' | 'applied'; target?: Target };
type Operation = {
    stored?: StoredOperation;
    phase: 'writing' | 'unknown' | 'reading' | 'awaiting' | 'storage-error';
    notice: string;
    readback?: () => Promise<void>;
};

function storageKey(actor: string) {
    return `ops-portal:admin-operation:v1:${encodeURIComponent(actor)}`;
}

function ownsRecord(actor: string, key: string) {
    const value = sessionStorage.getItem(storageKey(actor));
    return value !== null && JSON.parse(value)?.key === key;
}

function describeTarget(type: OperationType, value: Receipt | undefined): Target | undefined {
    if (!value || type === 'download-authorization') return;
    const id = value[isCatalog(type) ? catalogs[type].id : type === 'grants' ? 'grant_id' : 'file_id'];
    const version = value[type === 'file-upload' ? 'version' : 'revision'];
    if (!isId(id) || !isRevision(version)) return;
    if (isCatalog(type)) return { id, version };
    if (!isId(value.brand_id)) return;
    if (type === 'file-upload') return { id, version, brandId: value.brand_id };
    if (isId(value.employee_id)) return { id, version, brandId: value.brand_id, employeeId: value.employee_id };
}

function identityTarget(path:string,body:unknown,value:Receipt):Target|undefined {
    const employee=value?.employee_id, expected=(body as {expected_revision?:number})?.expected_revision;
    if(!isId(employee) || !isIdentity(value,employee) || typeof expected!=='number' ||
        !Number.isSafeInteger(expected) || value.revision!==expected+1)return;
    const base=identityPath(employee);
    if(path===base+'/recheck' || path===base+'/revoke' && value.status==='REVOKED')return {id:employee,version:value.revision};
}

function parseTarget(type: OperationType, target: Target | undefined) {
    if (!target || !isId(target.id) || !isRevision(target.version)) return;
    if (isCatalog(type) || type==='feishu-identity') return { id: target.id, version: target.version };
    if (!isId(target.brandId)) return;
    if (type === 'membership' && isRevision(target.epoch) && (target.moduleId === undefined || isModule(target.moduleId))) {
        return { id: target.id, version: target.version, brandId: target.brandId, moduleId: target.moduleId, epoch: target.epoch };
    }
    if (type === 'file-upload') return { id: target.id, version: target.version, brandId: target.brandId };
    if (type === 'grants' && isId(target.employeeId)) return { id: target.id, version: target.version, brandId: target.brandId, employeeId: target.employeeId };
}

async function readTarget(type: OperationType, target: Target) {
    const enc = encodeURIComponent;
    if(type==='feishu-identity') {
        const identity=await readIdentity(target.id);
        if(identity.revision>=target.version)return;
        throw new Error('READBACK_MISMATCH');
    }
    if (type === 'membership' && target.brandId && target.epoch) {
        return verifyMembership(target.id, target.brandId, target.moduleId, target.epoch, target.version);
    }
    if (type === 'file-upload' && target.brandId) {
        const result = await coreRequest<Receipt>(`/files/${enc(target.id)}/metadata?brand_id=${enc(target.brandId)}`);
        if (result.file_id === target.id && result.brand_id === target.brandId && result.version === target.version) return;
    } else if (type === 'grants' && target.employeeId && target.brandId) {
        const rows = await coreAll<Receipt>(`/employees/${enc(target.employeeId)}/grants?brand_id=${enc(target.brandId)}`);
        if (rows.some(row => row.grant_id === target.id && row.employee_id === target.employeeId && row.brand_id === target.brandId && isRevision(row.revision) && row.revision >= target.version)) return;
    } else if (isCatalog(type)) {
        const catalog = catalogs[type];
        const rows = await coreAll<Receipt>(catalog.path);
        if (rows.some(row => row[catalog.id] === target.id && isRevision(row.revision) && row.revision >= target.version)) {
            if (type === 'employee-uac') await verifyUacRegistration(target.id);
            return;
        }
    }
    throw new Error('READBACK_MISMATCH');
}

const unknownNotice = '提交结果未知，已停止再次提交。请按原操作核对。';
const awaitingNotice = '已保存，但最新记录读取失败。已锁定再次提交；请仅重试读取已保存结果。';
const storageNotice = '无法安全读取或更新本标签页的操作记录，管理写入保持锁定。';

function restore(actor: string): Operation | null {
    try {
        const value = sessionStorage.getItem(storageKey(actor));
        if (value === null) return null;
        const record = JSON.parse(value) as Partial<StoredOperation> | null;
        if (!record || typeof record.key !== 'string' || !uuidPattern.test(record.key) || !isType(record.type)) throw new Error('INVALID_OPERATION');
        const stored: StoredOperation = { key: record.key, type: record.type, phase: 'unverified' };
        if (record.phase === 'unverified') return { stored, phase: 'unknown', notice: unknownNotice };
        const target = parseTarget(record.type, record.target);
        if (record.phase !== 'applied' || !target) throw new Error('INVALID_OPERATION');
        stored.phase = 'applied';
        stored.target = target;
        return { stored, phase: 'awaiting', notice: awaitingNotice, readback: () => readTarget(stored.type, target) };
    } catch {
        return { phase: 'storage-error', notice: storageNotice };
    }
}

type NotApplied = { outcome: 'NOT_APPLIED'; code?: string };
function rejectionResult(error: unknown): NotApplied | undefined {
    if (isUnknown(error)) return;
    return { outcome: 'NOT_APPLIED', code: (error as Failure).code };
}

type Run = (type: OperationType, path: string, method: string, body: unknown, readback: Readback) => Promise<void | NotApplied>;
type Mutation = { run: Run; busy: boolean; unknown: boolean; operation: Operation | null; notice: string; verifyReadback: () => Promise<void> };
const MutationContext = createContext<Mutation | null>(null);

type ServerOperationState = { actor: string; ready: boolean; blocked: boolean; notice: string };
function useServerOperationGate(actor: string | undefined) {
    const current = useRef<AbortController | null>(null);
    const unresolved = useRef(new Map<string, string>());
    const [state, setState] = useState<ServerOperationState | null>(null);

    const refresh = useCallback(async (uncertainID?: string) => {
        if (!actor) return;
        if (uncertainID) unresolved.current.set(actor, uncertainID);
        current.current?.abort();
        const request = new AbortController();
        current.current = request;
        setState(previous => ({ actor, ready: false, blocked: previous?.actor === actor && previous.blocked, notice: '正在读取操作记录…' }));
        try {
            const rows = await openOperations(actor, request.signal);
            if (request.signal.aborted) return;
            const unknownID = unresolved.current.get(actor);
            if (unknownID) {
                const observed = rows.find(row => row.operation_id === unknownID);
                if (observed) unresolved.current.delete(actor);
                else {
                    try {
                        const detail = await getOperation(actor, unknownID, request.signal);
                        if (request.signal.aborted) return;
                        unresolved.current.delete(actor);
                        rows.push(detail);
                    } catch {
                        if (request.signal.aborted) return;
                        // Missing or failed readback cannot prove non-application.
                    }
                }
            }
            const unknown = unresolved.current.has(actor);
            const blocked = unknown || rows.some(receiptOccupiesGate);
            setState({ actor, ready: true, blocked, notice: unknown ? '提交结果未知。当前还未找到回执，请稍后重查，勿重复提交。' :
                blocked ? '有尚未核验的操作，请前往我的操作。' : '' });
        } catch {
            if (!request.signal.aborted) setState({ actor, ready: false, blocked: true, notice: '暂时无法读取操作记录，管理写入保持锁定。' });
        }
    }, [actor]);

    useEffect(() => {
        if (!actor) return;
        const refreshFromServer = () => { void refresh(); };
        refreshFromServer();
        window.addEventListener('focus', refreshFromServer);
        window.addEventListener(operationReceiptsChanged, refreshFromServer);
        return () => {
            current.current?.abort();
            window.removeEventListener('focus', refreshFromServer);
            window.removeEventListener(operationReceiptsChanged, refreshFromServer);
        };
    }, [actor, refresh]);

    return { state: state?.actor === actor ? state : null, refresh };
}

export function OperationGuard({ children, navigateToOperations }: { children: React.ReactNode; navigateToOperations?: () => void }) {
    const auth = useAuth();
    const { user, refresh } = auth;
    const receiptMode = operationReceiptsEnabled();
    const activeEmployee = useRef(user?.employee_id);
    activeEmployee.current = user?.employee_id;
    const actor = user?.is_superadmin ? user.employee_id : undefined;
    const server = useServerOperationGate(receiptMode ? user?.employee_id : undefined);
    const [writing, setWriting] = useState(false);
    const writingReceipt = useRef<{ actor: string; operationId: string } | null>(null);
    const activeIdentity = useRef({ actor });
    if (activeIdentity.current.actor !== actor) activeIdentity.current = { actor };
    const identity = activeIdentity.current;
    const operations = useRef(new Map<string, Operation | null>());
    const [notices, setNotices] = useState(new Map<string, string>());

    if (actor && !operations.current.has(actor)) operations.current.set(actor, restore(actor));

    function update(owner: string, operation: Operation | null, notice = '') {
        operations.current.set(owner, operation);
        setNotices(previous => new Map(previous).set(owner, notice));
    }

    function clear(owner: string, operation: Operation, notice: string) {
        try {
            if (!operation.stored || !ownsRecord(owner, operation.stored.key)) throw new Error('OPERATION_CHANGED');
            sessionStorage.removeItem(storageKey(owner));
            update(owner, null, notice);
        } catch {
            update(owner, { ...operation, phase: operation.readback ? 'awaiting' : 'storage-error', notice: storageNotice });
        }
    }

    async function read(owner: string, current: Operation, expectedIdentity: typeof identity, refreshIdentity = false) {
        if (activeIdentity.current !== expectedIdentity || !current.readback) return;
        update(owner, { ...current, phase: 'reading', notice: '已保存。正在读取最新记录…' });
        let verified = false;
        try {
            await current.readback();
            if (activeIdentity.current !== expectedIdentity) throw new Error('ADMIN_CHANGED');
            verified = true;
            if (refreshIdentity && !await refresh()) throw new Error('IDENTITY_REFRESH_FAILED');
            clear(owner, current, '操作已完成，结果已更新。');
        } catch {
            update(owner, { ...current, phase: 'awaiting', notice: awaitingNotice });
            if (refreshIdentity && !verified && activeIdentity.current === expectedIdentity) await refresh();
        }
    }

    const runProtected: Run = async (type, path, method, body, readback) => {
        if (!actor || !server.state?.ready || server.state.blocked || activeIdentity.current !== identity ||
            writingReceipt.current || operations.current.get(actor)) return;
        const operationId = crypto.randomUUID();
        const idempotencyKey = crypto.randomUUID();
        const reservation = { actor, operationId };
        writingReceipt.current = reservation;
        setWriting(true);
        setNotices(previous => new Map(previous).set(actor, ''));
        let uncertain: string | undefined = operationId;
        try {
            const result = await coreRequest<Receipt>(path, { method, body, operationId, idempotencyKey });
            if (activeIdentity.current !== identity) return;
            if (type === 'employees' && method === 'PUT' && path === `/employees/${encodeURIComponent(actor)}/superadmin`) {
                await auth.refresh();
                if (activeEmployee.current === actor) navigateToOperations?.();
            } else {
                // Refresh existing views only. The user must explicitly confirm
                // the durable receipt after a separate validated object read.
                try { await readback(result); } catch { /* Core receipt remains discoverable. */ }
            }
        } catch (error) {
            const rejected = rejectionResult(error);
            if (rejected) uncertain = undefined;
            if (activeIdentity.current === identity) {
                setNotices(previous => new Map(previous).set(actor, error instanceof Error ? mutationError(type, error) : '提交结果未知，请核对我的操作。'));
                return rejected;
            }
        } finally {
            if (writingReceipt.current === reservation) {
                writingReceipt.current = null;
                setWriting(false);
            }
            if (activeEmployee.current === actor) await server.refresh(uncertain);
        }
    };

    const run: Run = async (type, path, method, body, readback) => {
        if (!actor || activeIdentity.current !== identity || operations.current.get(actor)) return;
        // A page restored from browser history may have missed a legacy write in this tab.
        const existing = restore(actor);
        if (existing) {
            update(actor, existing);
            return;
        }
        // Core's membership PUTs use the compatibility path and do not issue durable receipts.
        if (type === 'membership' && receiptMode && (!server.state?.ready || server.state.blocked || writingReceipt.current)) return;
        if (receiptMode && type !== 'membership' && type !== 'download-authorization' && (type !== 'file-upload' || operationReceiptUploadsEnabled())) {
            return runProtected(type, path, method, body, readback);
        }
        const stored: StoredOperation = { key: crypto.randomUUID(), type, phase: 'unverified' };
        try {
            sessionStorage.setItem(storageKey(actor), JSON.stringify(stored));
        } catch {
            update(actor, { phase: 'storage-error', notice: storageNotice });
            return;
        }
        const writing: Operation = { stored, phase: 'writing', notice: '' };
        update(actor, writing);
        let result: Receipt;
        try {
            result = await coreRequest<Receipt>(path, { method, body, idempotencyKey: stored.key });
        } catch (error) {
            const details = error instanceof Error ? mutationError(type, error) : '未取得请求结果。';
            const rejected = rejectionResult(error);
            if (rejected) clear(actor, writing, details);
            else update(actor, { ...writing, phase: 'unknown', notice: `${unknownNotice} ${details}` });
            return rejected;
        }

        const selfDemotion = type === 'employees' && method === 'PUT'
            && path === `/employees/${encodeURIComponent(actor)}/superadmin`
            && (body as { enabled?: boolean } | undefined)?.enabled === false;
        const target = type === 'membership' ? membershipWriteTarget(path, body, result)
            : type==='feishu-identity' ? identityTarget(path, body, result) : describeTarget(type, result);
        const confirmed: StoredOperation = target ? { ...stored, phase: 'applied', target } : stored;
        if (target) {
            try {
                if (!ownsRecord(actor, stored.key)) throw new Error('OPERATION_CHANGED');
                sessionStorage.setItem(storageKey(actor), JSON.stringify(confirmed));
            } catch {
                // The initial unverified lock still protects a reload.
            }
        }
        if (type === 'download-authorization') {
            if (activeIdentity.current !== identity) {
                update(actor, { ...writing, phase: 'unknown', notice: unknownNotice });
                return;
            }
            try {
                await readback(result);
                clear(actor, writing, '操作已完成，结果已更新。');
            } catch {
                update(actor, { ...writing, phase: 'unknown', notice: unknownNotice });
            }
            return;
        }
        if (!target) {
            update(actor, { ...writing, phase: 'unknown', notice: unknownNotice });
            if (selfDemotion && activeIdentity.current === identity) await refresh();
            return;
        }
        const current: Operation = { stored: confirmed, phase: 'awaiting', notice: awaitingNotice, readback: selfDemotion ? async () => {
            const me = await coreRequest<Receipt>('/me');
            if (target.id !== actor || me.employee_id !== actor || me.is_superadmin !== false
                || !isRevision(me.revision) || me.revision < target.version) throw new Error('READBACK_MISMATCH');
        } : async () => {
            if (type === 'membership') await readTarget(type, target);
            await readback(result);
        } };
        update(actor, current);
        await read(actor, current, identity, selfDemotion);
    };

    const operation = (actor && operations.current.get(actor)) || null;
    async function verifyReadback() {
        const current = actor && operations.current.get(actor);
        if (actor && current && current.phase === 'awaiting') await read(actor, current, identity);
    }

    const serverBlocked = receiptMode && (!server.state?.ready || server.state.blocked);
    const notice = actor ? server.state?.notice || notices.get(actor) || '' : '';
    return <MutationContext.Provider value={{ run, busy: writing || operation?.phase === 'writing' || operation?.phase === 'reading', unknown: !actor || !!operation || serverBlocked, operation, notice, verifyReadback }}>{children}</MutationContext.Provider>;
}

export function useMutation() {
    const mutation = useContext(MutationContext);
    if (!mutation) throw new Error('OperationGuard is required');
    return mutation;
}

export function MutationFeedback() {
    const { operation, busy, notice, verifyReadback } = useMutation();
    const status = operation?.notice || notice;
    const needsManualReview = operationReceiptsEnabled() && operation?.phase === 'unknown' && operation.stored?.phase === 'unverified';
    return <>
        {status && <p role="status" className="admin-notice">{status}{operationReceiptsEnabled() && !operation && <> <Link to="/operations">查看我的操作</Link></>}{operation?.stored?.target && <span> 已保存记录：{operation.stored.target.id}</span>}</p>}
        {needsManualReview && <p className="admin-notice">请保留此标签页。请在原业务列表核对原操作，或<Link to="/admin/cockpit/security">查看审计记录</Link>。如仍无法确认，请联系负责人处理。</p>}
        {operation?.phase === 'awaiting' && operation.readback && <button type="button" disabled={busy} onClick={() => void verifyReadback()}>重新读取已保存结果</button>}
    </>;
}
