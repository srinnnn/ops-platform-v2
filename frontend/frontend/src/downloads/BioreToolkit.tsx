import React, { useEffect, useState } from 'react';
import { bioreApp, bioreBrand } from '../api/p4';

const bioreComponents = [
  [
    'biore-worker',
    '碧柔 Windows 执行程序',
    '将完整 ZIP 解压到固定目录，首次运行 Enable-BioreAssistant.ps1。它会启动助手并设置当前 Windows 用户登录后自动运行。',
  ],
  [
    'biore-chrome',
    '碧柔 Chrome 助手',
    '完整解压扩展包，按公司的 Chrome 扩展安装方式加载。在已登录千牛、OMS 的浏览器中，用本机程序显示的连接码完成配对。',
  ],
] as const;
const bapeApp = 'p4-bape-price-verification';
const anfHcoApp = 'p4-anf-hco-review';
const anfHcoBrands = new Map([
  ['e4df136a99874a164cf5910e8f8921c9', 'ANF'],
  ['ac21743329a6a4f80f7be4438c19c5ef', 'HCO'],
]);
const bapeAdjustApp = 'p3-bape-price-adjustment';

type ToolkitProfile = {
  applicationId: string;
  title: string;
  workbench: string;
  components: ReadonlyArray<readonly [string, string, string, optional?: boolean]>;
  readyOnly?: boolean;
};

const bioreProfile: ToolkitProfile = {
  applicationId: bioreApp,
  title: '碧柔复查安装组件',
  workbench: '打开碧柔复查工作区',
  components: bioreComponents,
};

const bapeProfile: ToolkitProfile = {
  applicationId: bapeApp,
  title: 'BAPE 员工执行工具',
  workbench: '打开 BAPE 价格核验工作区',
  components: [
    ['bape-catalog-collector', 'BAPE 员工执行工具', '解压后双击「安装 BAPE 员工工具」。价格核验和价格调整共用这一次安装。'],
  ],
  readyOnly: true,
};
const bapeAdjustProfile: ToolkitProfile = {
  ...bapeProfile, applicationId: bapeAdjustApp, workbench: '打开 BAPE 价格调整工作区',
};

function anfHcoProfile(brand: string): ToolkitProfile {
  return {
    applicationId: anfHcoApp,
    title: brand + ' 员工执行工具',
    workbench: '打开 ' + brand + ' 活动复查工作区',
    components: [
      ['p4-pilot-worker', 'ANF / HCO 员工执行工具', '解压后双击「安装 ANF 和 Hollister 员工工具」，点击「安装」。两个品牌只需安装一次。'],
    ],
    readyOnly: true,
  };
}
const anfProfile = anfHcoProfile('ANF');
const hcoProfile = anfHcoProfile('HCO');
interface Release {
  id: string;
  name: string;
  available: boolean;
  version: string | null;
  size: number | null;
  sha256: string | null;
  path: string | null;
}
export default function BioreToolkit({ brandId }: { brandId: string }) {
  return brandId === bioreBrand ? <ToolkitCatalogue brandId={brandId} profile={bioreProfile}/> : null;
}

export function BapeToolkit({ brandId, applicationId }: { brandId: string; applicationId?: string | null }) {
  const specified = applicationId === bapeApp || applicationId === bapeAdjustApp;
  const profile = applicationId === bapeAdjustApp ? bapeAdjustProfile : bapeProfile;
  return <ToolkitCatalogue brandId={brandId} profile={profile} fallback={specified ? undefined : bapeAdjustProfile}/>;
}

export function isAnfHcoToolkitBrand(brandId: string) {
  return anfHcoBrands.has(brandId);
}

export function AnfHcoToolkit({ brandId }: { brandId: string }) {
  const brand = anfHcoBrands.get(brandId);
  return brand ? <ToolkitCatalogue brandId={brandId} profile={brand === 'ANF' ? anfProfile : hcoProfile}/> : null;
}

function ToolkitCatalogue({ brandId, profile, fallback }: { brandId: string; profile: ToolkitProfile; fallback?: ToolkitProfile }) {
  const [activeProfile, setActiveProfile] = useState(profile);
  const bape = profile === bapeProfile || profile === bapeAdjustProfile;
  const [items, setItems] = useState<Release[]>([]);
  const [status, setStatus] = useState('正在读取授权版本…');
  const [attempt, reload] = useState(0);
  const [showReadError, setShowReadError] = useState(false);
  const [waitingForInstaller, setWaitingForInstaller] = useState(false);
  useEffect(() => {
    const c = new AbortController();
    setItems([]);
    setActiveProfile(profile);
    setShowReadError(false);
    setWaitingForInstaller(false);
    setStatus('正在读取授权版本…');
    const encodedBrand = encodeURIComponent(brandId);
    let selected = profile;
    let toolkitPath = profile.readyOnly
      ? '/api/core/v1/application-toolkits/' + encodedBrand + '/' + profile.applicationId
      : '/api/core/v1/brand-toolkits/' + encodedBrand;
    const read = () => fetch(toolkitPath, {
      signal: c.signal,
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
    });
    read().then(async response => {
        if (response.status === 403 && fallback) {
          selected = fallback;
          toolkitPath = '/api/core/v1/application-toolkits/' + encodedBrand + '/' + selected.applicationId;
          return read();
        }
        return response;
      })
      .then(async (response) => {
        if (!response.ok) {
          if (bape && response.status !== 403 && response.status !== 404 && !c.signal.aborted) setShowReadError(true);
          throw Error(response.status === 403 ? '当前账号没有下载权限。' : '暂时无法读取组件版本。');
        }
        const data = await response.json();
        if (data.brand_id !== brandId || !Array.isArray(data.items) ||
            (profile.readyOnly && data.application_id !== selected.applicationId))
          throw Error('组件目录与当前品牌不匹配。');
        const items: Release[] = data.items;
        if (profile.applicationId === anfHcoApp && items.length === 2 &&
            items.some(item => item?.id === 'anf-hco-review-tool') &&
            items.some(item => item?.id === 'p4-pilot-worker')) {
          if (!c.signal.aborted) {
            setWaitingForInstaller(true);
            setStatus('员工执行工具待发布。你可以先进入工作区。');
          }
          return;
        }
        if (bape && !items.some(item => item?.id === 'bape-catalog-collector'
            && item.version === 'bape-setup-1.0.0-' + item.sha256?.slice(0, 12))) {
          if (!c.signal.aborted) {
            setActiveProfile(selected);
            setWaitingForInstaller(true);
            setStatus('员工工具待发布。你可以先进入工作区。');
          }
          return;
        }
        const components = selected.components;
        const expectedIds = new Set(components.map(([id]) => id));
        if (items.some((item) => !item || !expectedIds.has(item.id)))
          throw Error('组件目录与当前品牌不匹配。');
        for (const [id, , , optional] of components) {
          const matches = items.filter((item) => item.id === id);
          if (!matches.length && optional) continue;
          if (matches.length !== 1) throw Error('组件目录还不完整。');
          const item = matches[0];
          const filePath = toolkitPath + '/' + id + '/content';
          const validPath = item.path === filePath + '/' + item.sha256 || (!bape && item.path === filePath);
          if (
            typeof item.available !== 'boolean' ||
            (item.available &&
              (!validPath ||
                !item.version ||
                !Number.isSafeInteger(item.size) ||
                Number(item.size) <= 0 ||
                !/^[a-f0-9]{64}$/.test(item.sha256 || '')))
          )
            throw Error('组件版本信息无效。');
        }
        if (!c.signal.aborted) {
          setActiveProfile(selected);
          setItems(items);
          setStatus('');
        }
      })
      .catch((e) => {
        if (!c.signal.aborted) setStatus(e.message);
      });
    return () => c.abort();
  }, [brandId, attempt, profile, fallback]);
  if (profile.readyOnly && !showReadError && !waitingForInstaller && !items.some((item) => item.available)) return null;
  return (
    <section className="space-panel" aria-label={profile.title}>
      <h3>{profile.title}</h3>
      {status && (
        <p role="status">
          {status}{' '}
          <button type="button" onClick={() => reload((v) => v + 1)}>
            刷新版本
          </button>
        </p>
      )}
      {!waitingForInstaller && !showReadError && <ul>
        {activeProfile.components.map(([id, name, help, optional]) => {
          const item = items.find((i) => i.id === id);
          if (!item && optional) return null;
          return (
            <li key={id}>
              <strong>{name}</strong>
              <p>{help}</p>
              {item?.available && item.path ? (
                <>
                  <a href={item.path} download>
                    下载 {name} · {item.version}
                  </a>
                  <details>
                    <summary>文件校验信息</summary>
                    <p>{item.size} 字节</p>
                    <code>{item.sha256}</code>
                  </details>
                </>
              ) : (
                <span>{status ? '版本待核对' : '安装包待发布'}</span>
              )}
            </li>
          );
        })}
      </ul>}
      <a href={'/brands/' + encodeURIComponent(brandId) + '/applications/' + activeProfile.applicationId}>{activeProfile.workbench}</a>
    </section>
  );
}
