import { bioreBrand } from '../api/p4';

export interface Brand {
  brand_id: string;
  name: string;
  display_name?: string;
  official_name?: string | null;
  aliases?: string[] | null;
  status: string;
  verification_status?: 'VERIFIED' | 'PENDING';
  access_epoch: number;
  revision: number;
}

export function brandName(brand: Brand) {
  return brand.display_name || brand.name;
}
export interface Application { application_id: string; module_id: string; name: string; actions: string[]; active: boolean; revision: number }
export interface Permission { module_id: string; application_id: string; action: string }
export interface Permissions { employee_id: string; brand_id: string; permissions: Permission[]; authorization_revision: number }

// Presentation mapping is not an authorization source. No unverified external URLs.
export const modules = { P1: '数据中心', P2: '图片中心', P3: '配置中心', P4: '复查中心' } as const;
export function applicationPath(brand: string, application: string) {
  return `/brands/${encodeURIComponent(brand)}/applications/${encodeURIComponent(application)}`;
}
export function dailyReportPath(brand: string, app: Application) {
  return brand === bioreBrand && app.module_id === 'P1' && app.application_id === 'p1-biore-daily-report'
    ? `/p1/${encodeURIComponent(brand)}/${encodeURIComponent(app.application_id)}/` : null;
}
export function legacyRoute(hash: string): string | null {
  const routes: Record<string, string> = { hero: '/welcome', home: '/home', workbench: '/brands', downloads: '/downloads', assets: '/assets', login: '/login', 'dashboard-data': '/home' };
  const key = hash.replace(/^#\//, '');
  return Object.hasOwn(routes, key) ? routes[key] : null;
}
