import { coreRequest } from './core';

export type UacRegistrationStatus = 'UNREGISTERED' | 'PENDING' | 'BOUND';

export interface UacRegistration {
    status: UacRegistrationStatus;
    uac_id?: string;
    work_id?: string;
}

export const uacRegistrationLabels = {
    UNREGISTERED: '未登记',
    PENDING: '待首次登录',
    BOUND: '已绑定',
} satisfies Record<UacRegistrationStatus, string>;

export async function readUacRegistration(employeeId: string, signal?: AbortSignal): Promise<UacRegistration> {
    const result = await coreRequest<{ employee_id?: unknown; status?: unknown; uac_id?: unknown; work_id?: unknown }>(
        `/employees/${encodeURIComponent(employeeId)}/uac-registration`, { signal },
    );
    if (result?.employee_id !== employeeId ||
        (result.status !== 'UNREGISTERED' && result.status !== 'PENDING' && result.status !== 'BOUND')) {
        throw new Error('无法确认该员工的 UAC 登录状态。');
    }
    return {
        status: result.status,
        uac_id: result.status === 'BOUND' && typeof result.uac_id === 'string' ? result.uac_id : undefined,
        work_id: result.status !== 'UNREGISTERED' && typeof result.work_id === 'string' ? result.work_id : undefined,
    };
}

export async function verifyUacRegistration(employeeId: string): Promise<UacRegistration> {
    const registration = await readUacRegistration(employeeId);
    if (registration.status === 'UNREGISTERED') throw new Error('尚未读到 UAC 登录名登记结果。');
    return registration;
}

export function validUacLogin(value: string) {
    return value.length > 0 && new TextEncoder().encode(value).length <= 256 &&
        value === value.trim() && value === value.toLowerCase() && !/\p{Cc}/u.test(value);
}
