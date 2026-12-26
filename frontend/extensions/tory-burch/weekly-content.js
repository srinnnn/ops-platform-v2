(() => {
  'use strict';
  if (window !== window.top || location.origin !== 'https://youshu.tencent.com') return;
  const project = 'ToryBurch线上精品店';
  const widgets = {
    uv: {widget: 35605880, day: 110307944, first: 128836323, columns: 24},
    paid: {widget: 35605737, day: 110307504, first: 128835776, columns: 25},
  };
  const initial = location.href;
  const url = new URL(initial);
  const store = url.searchParams.get('ka_id');
  const size = 2000;

  function require(ok) {
    if (!ok) throw Error('INCOMPLETE');
  }

  async function read(path, body) {
    require(location.href === initial);
    const response = await fetch(path, {
      method: 'POST', mode: 'same-origin', credentials: 'same-origin', redirect: 'error',
      cache: 'no-store', headers: {'Content-Type': 'application/json'},
      signal: AbortSignal.timeout(18000), body: JSON.stringify(body),
    });
    require(response.status === 200 && location.href === initial);
    return response.json();
  }

  async function checkStore() {
    require(url.pathname === '/dc/auto/report/page' && url.searchParams.get('app_id') === '9' &&
      url.searchParams.get('rId') === '916' && store && url.searchParams.getAll('ka_id').length === 1);
    const {code, data} = await read('/dc/api/getUserInfo', {ka_id: store, isDemo: false});
    require(code === 0 && data?.kaNmae === project && String(data.kaId) === store &&
      data.ka_id_list?.some(k => String(k.ka_id) === store && k.ka_name === project));
  }

  async function report(kind, {task_id, week_start: start, week_end: end}) {
    const spec = widgets[kind];
    const seen = new Set(), days = new Set(), pages = [];
    let headers;
    for (let page = 1; page <= 32; page++) {
      const {status_code, data} = await read('/server/api/widget/get_data', {
        portal_id: 3604, page_id: 144339, widget_id: spec.widget,
        where_direct: [{field_id: spec.day, type: 'BETWEEN', expr_rule: 'DATE', value: JSON.stringify([start, end])}],
        where: [], like: [], filter: [],
        orderby: [spec.first, spec.first + 11].map(widget_field_id => ({widget_field_id, type: -1})),
        paging: {page, size}, is_cockpit: 1, is_push: 0, is_cache: 1, isIframe: 1,
      });
      require(status_code === 0 && data?.paging?.page === page && data.paging.size === size &&
        Array.isArray(data.items) && data.items.length <= size && Array.isArray(data.fields) &&
        data.fields.length === spec.columns && data.fields.every((f, i) => f.widget_field_id === spec.first + i &&
          f.widget_id === spec.widget && typeof f.widget_field_name === 'string'));
      const names = data.fields.map(f => f.widget_field_name);
      require(!headers || names.every((name, i) => headers[i] === name));
      headers = names;
      // paging.total is page capacity. Only an empty terminal page proves the end.
      if (!data.items.length) {
        require(days.size === 7);
        return {task_id, project, start, end, widget: spec.widget, headers, pages,
          total: seen.size, page_size: size, terminal_page: page};
      }
      require(!pages.length || pages.at(-1).rows.length === size);
      const rows = data.items.map(raw => {
        const values = headers.map((_, i) => {
          const key = 'w_f_c_' + (spec.first + i);
          const value = kind === 'uv' && (i === 1 || i === 2) ? raw[key + '_dim'] ?? raw[key] : raw[key];
          if ((i === 4 || kind === 'paid' && i === 3 || kind === 'uv' && i === 2) &&
              typeof value === 'string' && /^(0|[1-9][0-9]{0,14})$/.test(value)) return Number(value);
          return value;
        });
        const key = JSON.stringify(values.slice(0, 5));
        require(!seen.has(key) && values.every(v => v === null || typeof v === 'string' || Number.isFinite(v)) &&
          /^\d{4}-\d{2}-\d{2}$/.test(values[0]) && values[0] >= start && values[0] <= end);
        seen.add(key);
        days.add(values[0]);
        return values;
      });
      pages.push({page, rows});
    }
    throw Error('INCOMPLETE');
  }

  async function collect(job) {
    const {week_start: start, week_end: end} = job;
    require(/^[a-f0-9]{32}$/.test(job.task_id) && /^\d{4}-\d{2}-\d{2}$/.test(start) &&
      /^\d{4}-\d{2}-\d{2}$/.test(end) && new Date(start).getUTCDay() === 0 &&
      Date.parse(end) - Date.parse(start) === 6 * 86400000 && Date.parse(end + 'T00:00:00+08:00') + 86400000 <= Date.now());
    await checkStore();
    const uv = await report('uv', job);
    const paid = await report('paid', job);
    await checkStore();
    require(location.href === initial);
    return {uv, paid};
  }

  chrome.runtime.onMessage.addListener((job, sender, reply) => {
    if (sender.id !== chrome.runtime.id || sender.tab || job?.namespace !== 'tory-burch-weekly' ||
        job.action !== 'collect') return false;
    collect(job).then(reply, () => reply({error: 'SOURCE'}));
    return true;
  });
})();
