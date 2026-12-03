import { afterEach, expect, it, vi } from 'vitest';
import { readDailyRuns } from './dailyRuns';
import { bioreBrand } from './p4';

const path = '/p1/' + bioreBrand + '/p1-biore-daily-report/';
const row = {job_id:'day-1', report_date:'2026-12-01', state:'succeeded', created_at:'2026-12-02T00:00:00+08:00'};
const signal = new AbortController().signal;
afterEach(() => vi.unstubAllGlobals());

it('keeps only employee report fields from the scoped service', async () => {
  const fetcher = vi.fn().mockResolvedValue(Response.json([{...row, downloads:{}}]));
  vi.stubGlobal('fetch', fetcher);
  await expect(readDailyRuns(path, signal)).resolves.toEqual([row]);
  expect(fetcher).toHaveBeenCalledWith(path + 'api/runs', {credentials:'same-origin',cache:'no-store',redirect:'error',signal});
});
it('refuses other destinations before sending a request', async () => {
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  await expect(readDailyRuns('//other.invalid' + path, signal)).rejects.toThrow();
  expect(fetcher).not.toHaveBeenCalled();
});
it('does not present invalid report dates or denied access as empty history', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json([{...row, report_date:'2026-02-31'}]))
    .mockResolvedValueOnce(new Response(null,{status:403})));
  await expect(readDailyRuns(path, signal)).rejects.toMatchObject({code:'INVALID_RESPONSE'});
  await expect(readDailyRuns(path, signal)).rejects.toMatchObject({status:403});
});
