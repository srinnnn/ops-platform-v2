export type DeviceMode = 'empty' | 'approving' | 'active' | 'paused' | 'revoking' |
  'clearing' | 'denied' | 'switched' | 'upgrade' | 'unknown';
export type DeviceState = Exclude<DeviceMode, 'unknown'> | 'connected' | 'offline' |
  'uncertain' | 'restricted' | 'unavailable' | 'revoked' | 'cleared' | 'clearFailed';

export interface DeviceView {
  readonly mode: DeviceMode;
  readonly state: DeviceState;
  /** 当前登记的操作标识。切换使用人后失效。 */
  readonly handle?: string;
  readonly name?: string;
  readonly pending?: boolean;
  readonly scheduled?: boolean;
  readonly expires?: string;
  readonly heartbeat?: string;
}

export interface DeviceClient {
  view(): Promise<DeviceView>;
  connect(handle?: string): Promise<DeviceView>;
  cancel(handle: string): Promise<DeviceView>;
  check(handle: string): Promise<DeviceView>;
  pause(handle: string): Promise<DeviceView>;
  resume(handle: string): Promise<DeviceView>;
  revoke(handle: string): Promise<DeviceView>;
  clear(handle: string): Promise<DeviceView>;
  onChange(listener: () => void): () => void;
}

export interface Release {
  version: string;
  source_sha256: string;
}
export type ReleaseStatus = 'current' | 'newer' | 'older' | 'different' | 'unknown';

interface ReleaseRuntime {
  getManifest(): {version: string};
  getURL(path: string): string;
}
interface ExtensionEvent<Listener> {
  addListener(listener: Listener): void;
  removeListener(listener: Listener): void;
}
interface Sender {
  id?: string;
  frameId?: number;
  url?: string;
  origin?: string;
  tab?: {id?: number; url?: string; pendingUrl?: string};
}
interface ClientRuntime {
  id: string;
  sendMessage(message: object): Promise<unknown>;
  onMessage: ExtensionEvent<(message: unknown, sender: Sender, reply: (value: unknown) => void) => boolean | void>;
}
interface WorkerAPI {
  runtime: ClientRuntime & ReleaseRuntime & {
    onStartup: ExtensionEvent<() => void>;
    onInstalled: ExtensionEvent<() => void>;
  };
  alarms: {
    get(name: string): Promise<{periodInMinutes?: number} | undefined>;
    create(name: string, options: {periodInMinutes: number}): Promise<void>;
    clear(name: string): Promise<boolean>;
    onAlarm: ExtensionEvent<(alarm: {name: string}) => void>;
  };
  tabs: {create(options: {url: string}): Promise<unknown>};
  permissions?: {
    contains(permissions: {origins: string[]}): Promise<boolean>;
    request(permissions: {origins: string[]}): Promise<boolean>;
  };
}

export interface CollectorSiteDescriptor {
  readonly id: string;
  readonly label: string;
  readonly origins: readonly string[];
}

export interface CollectorRpcRequest {
  readonly namespace: string;
  readonly action: string;
  readonly payload: unknown;
}

export interface CollectorRpcContext {
  readonly tabId: number;
  readonly origin: string;
}

export interface CollectorModule {
  readonly namespace: string;
  readonly requiresDeviceBinding?: boolean;
  readonly sites?: readonly CollectorSiteDescriptor[];
  handleMessage(request: CollectorRpcRequest, context: CollectorRpcContext): Promise<unknown>;
}

export interface WorkerOptions {
  readonly modules?: readonly CollectorModule[];
}

export interface SiteAccessStatus extends CollectorSiteDescriptor {
  readonly granted: boolean;
}

export interface SiteAccessClient {
  list(): Promise<SiteAccessStatus[]>;
  /** 在点击事件中直接调用，使用同一客户端最近一次 list() 核实的站点。 */
  request(siteId: string): Promise<SiteAccessStatus>;
}

export interface SitePermissionsAPI {
  contains?(permissions: {origins: string[]}): Promise<boolean>;
  request(permissions: {origins: string[]}): Promise<boolean>;
}

export interface PortalBridgeOptions {
  readonly origin: string;
  readonly namespaces: readonly string[];
  readonly maxPayloadBytes?: number;
  readonly targetWindow?: Window;
  readonly runtime?: ClientRuntime;
}

/** 在扩展的模块式 service worker 顶层调用一次，默认使用全局 chrome。 */
export function installWorker(browser?: WorkerAPI, options?: WorkerOptions): void;
export function createSiteAccessClient(runtime?: ClientRuntime, permissions?: SitePermissionsAPI): SiteAccessClient;
export function installPortalBridge(options: PortalBridgeOptions): () => void;
/** 仅供顶层扩展选项页调用。 */
export function createDeviceClient(runtime?: ClientRuntime): DeviceClient;
export function compareRelease(installed: Release, remote: Release, runtimeVersion: string): ReleaseStatus;
export function checkRelease(runtime?: ReleaseRuntime): Promise<ReleaseStatus>;
