// Both manifests are data. Updates always go through the fixed Portal page.
export const versionPattern = /^(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){2}$/;
export function compareRelease(installed, remote, version) {
  for (const row of [installed, remote]) {
    if (!row || typeof row.version !== 'string' || !versionPattern.test(row.version) ||
        typeof row.source_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(row.source_sha256)) return 'unknown';
  }
  if (installed.version !== version) return 'unknown';
  const current = installed.version.split('.').map(Number);
  for (const [i, n] of remote.version.split('.').map(Number).entries()) {
    if (n !== current[i]) return n > current[i] ? 'newer' : 'older';
  }
  return installed.source_sha256 === remote.source_sha256 ? 'current' : 'different';
}

async function read(url) {
  const response = await fetch(url, {
    redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer',
    cache: 'no-store', signal: AbortSignal.timeout(8000)
  });
  if (response.url !== url || response.status !== 200 || response.redirected) throw Error();
  const raw = await response.text();
  if (raw.length > 1024) throw Error();
  return JSON.parse(raw);
}

export async function checkRelease(runtime = globalThis.chrome?.runtime) {
  try {
    const [installed, remote] = await Promise.all([
      read(runtime.getURL('build.json')),
      read('https://rscsiyu-sit.baozun.com/review-extension.json')
    ]);
    return compareRelease(installed, remote, runtime.getManifest().version);
  } catch {
    return 'unknown';
  }
}
