import { apiFetch, isMaintenanceResponse } from './http.js';

export interface CoreOptions {
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
  idempotencyKey?: string;
  operationId?: string;
  auditManagementMetrics?: boolean;
  employeeAuthorizationMetrics?: boolean;
  businessActivityMetrics?: boolean;
}
export interface CorePage<T> { items: T[]; next_cursor: string | null }
export type Outcome = 'NOT_APPLIED' | 'UNKNOWN';
export interface CoreEmployee {
  employee_id: string;
  name: string;
  username?: string;
  status: 'ACTIVE' | 'INACTIVE';
  is_superadmin: boolean;
  revision: number;
}
export interface CoreAuthContext {
  status: 'booting' | 'authenticated' | 'anonymous' | 'error';
  user: CoreEmployee | null;
  error: string;
  logoutNotice: string;
  refresh: () => Promise<boolean>;
  login: () => Promise<boolean>;
  logout: () => Promise<void>;
}

const messages: Record<string, string> = {
  UNAUTHENTICATED: '登录已失效，请重新登录。',
  EMPLOYEE_NOT_PROVISIONED: '员工尚未预建或身份未绑定，请联系管理员。',
  PERMISSION_DENIED: '没有此操作权限。',
  RESOURCE_NOT_FOUND: '记录不存在或当前无权访问。',
  CSRF_FAILED: '会话校验失败，请重新登录后核对操作结果。',
  REVISION_CONFLICT: '记录已被修改，请重新读取并核对后再提交。',
  IDEMPOTENCY_CONFLICT: '此提交编号已用于不同的请求，请核对原操作。',
  BRAND_DISABLED: '品牌已停用，请重新核对所选品牌。',
  BRAND_NOT_ENABLED: '所选品牌尚未开通该应用。',
  VALIDATION_ERROR: '请求字段不符合要求，请检查输入后再提交。',
  INVALID_FILE_NAME: '文件名不符合要求，请修改文件名后再提交。',
  FILE_TOO_LARGE: '文件超过 Core 上传容量限制，请选择更小的文件。',
  UPLOAD_TIMEOUT: '上传超时，请检查连接及请求结果后再提交。',
  UPLOAD_CAPACITY_UNAVAILABLE: 'Core 上传容量暂不可用，请稍后手动提交。',
  FILE_ADAPTER_UNAVAILABLE: '当前环境的文件存储适配器不可用，请联系管理员。',
  FILE_INTEGRITY_ERROR: '文件完整性校验失败，请联系管理员核对原文件。',
  CURSOR_INVALID: '列表已变化，请从首页重新读取。',
  CURSOR_CONFLICT: '此分页位置已使用，请从首页重新读取。',
  OIDC_CONFIGURATION_REQUIRED: '公司登录尚未配置，请联系平台管理员。',
  DEPENDENCY_UNAVAILABLE: '依赖服务暂不可用，请稍后检查。',
  NETWORK_UNAVAILABLE: '网络连接失败。',
  MAINTENANCE: '系统维护期间未受理这次请求，请核对后再操作。',
  HTTP_202: 'Core 已受理请求，正在等待可核验的最终结果。',
  INVALID_RESPONSE: '服务响应不符合当前契约。',
};

export class ApiError extends Error {
  // Server error metadata only; this never authorizes automatic request replay.
  constructor(public status: number, public code: string, public requestId = '', public outcome: Outcome = 'NOT_APPLIED', public readonly retryable = false) {
    super(`${messages[code] || `请求未完成（${code}）`}${outcome === 'UNKNOWN' ? ' 操作结果未知，请先核对，勿重复提交。' : ''}`);
    this.name = 'ApiError';
  }
}

function safeRequestId(value: unknown): string {
  return typeof value === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(value) ? value : '';
}

export async function coreRequest<T>(path: string, options: CoreOptions = {}): Promise<T> {
  const method = (options.method || 'GET').toUpperCase();
  const mutating = !['GET', 'HEAD', 'OPTIONS'].includes(method);
  const headers = new Headers();
  if (options.employeeAuthorizationMetrics) headers.set('X-Ops-Employee-Metrics', 'authorization');
  if (options.businessActivityMetrics) headers.set('X-Ops-Activity-Metrics', 'business');
  if (options.auditManagementMetrics) headers.set('X-Ops-Audit-Metrics', 'management');
  let body: BodyInit | undefined;
  if (options.body instanceof FormData || options.body instanceof Blob) body = options.body;
  else if (options.body !== undefined) { headers.set('Content-Type', 'application/json'); body = JSON.stringify(options.body); }
  if (options.idempotencyKey) headers.set('Idempotency-Key', options.idempotencyKey);
  if (options.operationId) headers.set('Operation-Id', options.operationId);
  let response: Response;
  try { response = await apiFetch(path, { method, body, headers, signal: options.signal }); }
  catch (error) {
    if (!mutating && error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new ApiError(0, 'NETWORK_UNAVAILABLE', '', mutating ? 'UNKNOWN' : 'NOT_APPLIED');
  }
  if (mutating && response.status === 202) {
    throw new ApiError(202, 'HTTP_202', safeRequestId(response.headers.get('X-Request-ID')), 'UNKNOWN');
  }
  let payload: unknown;
  try { payload = await response.json(); }
  catch { throw new ApiError(response.status, 'INVALID_RESPONSE', safeRequestId(response.headers.get('X-Request-ID')), mutating ? 'UNKNOWN' : 'NOT_APPLIED'); }
  if (!response.ok) {
    if (isMaintenanceResponse(response, payload)) throw new ApiError(503, 'MAINTENANCE');
    const detail = (payload as { error?: { code?: unknown; request_id?: unknown; outcome?: unknown; retryable?: unknown } } | null)?.error;
    const code = typeof detail?.code === 'string' && /^[A-Z0-9_]{1,100}$/.test(detail.code) ? detail.code : `HTTP_${response.status}`;
    const requestId = safeRequestId(detail?.request_id);
    const outcome: Outcome = detail?.outcome === 'UNKNOWN' ? 'UNKNOWN' : detail?.outcome === 'NOT_APPLIED' ? 'NOT_APPLIED' : mutating ? 'UNKNOWN' : 'NOT_APPLIED';
    const retryable = typeof detail?.retryable === 'boolean' ? detail.retryable : false;
    throw new ApiError(response.status, code, requestId, outcome, retryable);
  }
  return payload as T;
}

export async function coreList<T>(path: string, signal?: AbortSignal, options: Pick<CoreOptions, 'employeeAuthorizationMetrics'> = {}): Promise<CorePage<T>> {
  const payload = await coreRequest<CorePage<T>>(path, { ...options, signal });
  if (!payload || !Array.isArray(payload.items) || (payload.next_cursor !== null && typeof payload.next_cursor !== 'string')) throw new ApiError(200, 'INVALID_RESPONSE');
  return payload;
}

// Small catalogs only. Refuse cycles/unbounded traversal rather than silently dropping brands.
export async function coreAll<T>(path: string, signal?: AbortSignal): Promise<T[]> {
  const items: T[] = [];
  const seen = new Set<string>();
  let current = path;
  for (let page = 0; page < 100; page++) {
    const result = await coreList<T>(current, signal);
    items.push(...result.items);
    if (result.next_cursor === null) return items;
    if (seen.has(result.next_cursor)) throw new ApiError(200, 'INVALID_RESPONSE');
    seen.add(result.next_cursor);
    const query = new URL(path, window.location.origin);
    query.searchParams.set('cursor', result.next_cursor);
    current = query.pathname + query.search;
  }
  throw new ApiError(200, 'INVALID_RESPONSE');
}
