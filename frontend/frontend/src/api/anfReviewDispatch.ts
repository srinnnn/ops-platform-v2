import {listJobs} from './anfBrowserJobs';
import {checkBrowserPlugin, reconnect} from '../workspace/AnfBrowserComparison';
import {platformTasksChanged} from './platformTasks';

// The server exposes scheduled_for until Core actually dispatches the task.
// Never decide eligibility using the workstation clock or revive a legacy draft.
export async function collectDueReviews(signal: AbortSignal) {
  if (!await checkBrowserPlugin(signal)) return;
  for (const brand of ['ANF','HCO'] as const) {
    if (signal.aborted) return;
    const jobs = await listJobs(brand,signal).catch(() => []);
    for (const job of jobs) {
      if (signal.aborted) return;
      if (job.status !== 'QUEUED' || !job.execution_id || job.scheduled_for) continue;
      if (await reconnect(job, signal).catch(() => false)) {
        window.dispatchEvent(new Event(platformTasksChanged));
      }
    }
  }
}

export function listenForBrowserReviews() {
  if (window !== window.top) return;
  const controller = new AbortController();
  const {signal} = controller;
  let checking = false;
  async function check() {
    if (signal.aborted || checking) return;
    checking = true;
    try {
      if (navigator.locks) {
        await navigator.locks.request('portal-anf-dispatch',{ifAvailable:true}, async lock => {
          if (lock) await collectDueReviews(signal);
        });
      } else await collectDueReviews(signal);
    } catch {
      // A different active tab or the next read can recover an interrupted check.
    } finally { checking = false; }
  }
  window.addEventListener('portal-anf-registered', check, {signal});
  window.addEventListener('online', check, {signal});
  const poll = window.setInterval(check, 20000);
  void check();
  return () => { controller.abort(); window.clearInterval(poll); };
}
