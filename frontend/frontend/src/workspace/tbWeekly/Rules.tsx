import {useLayoutEffect, useRef, useState} from 'react';
import {ApiError} from '../../api/core';
import {denied, request, time, valid, type Run} from './api';

type Rule = {prefix: string; channel: string};
type Version = {version: number; rules: Rule[]; created_at: string};
type Versions = {versions: Version[]};
type Group = {channel: string | null; amount: string | null; uv: number | null; orders: number | null};
type Preview = {preview_id: string; groups: Group[]};
type Draft = {task_id: string; version: number; rules: Rule[]};
type Props = {brand: string; sample?: Run; onDenied: () => void; suspended: boolean};

function issue(rules: Rule[]) {
  if (!rules.length || rules.length > 30) return '请保留 1 至 30 条规则。';
  const seen = new Set<string>();
  for (const rule of rules) {
    if ([rule.prefix, rule.channel].some(text => !text || text !== text.trim() || [...text].length > 40)) {
      return '请填全前缀和渠道，首尾不留空格，每项最多 40 个字。';
    }
    if (seen.has(rule.prefix)) return '前缀「' + rule.prefix + '」重复，请修改后试算。';
    seen.add(rule.prefix);
  }
  return '';
}

function same(a: Rule[], b: Rule[]) {
  return a.length === b.length && a.every((rule, i) => rule.prefix === b[i].prefix && rule.channel === b[i].channel);
}

function checkedVersions(value: Versions) {
  const versions = value?.versions;
  valid(Array.isArray(versions) && versions.length && versions.every((v, i) =>
    Number.isSafeInteger(v.version) && v.version > 0 && (!i || v.version < versions[i - 1].version) &&
    Array.isArray(v.rules) && !issue(v.rules) &&
    (v.version === 1 && v.created_at === '' || Number.isFinite(Date.parse(v.created_at)))));
  return versions;
}

function checkedPreview(value: Preview) {
  const count = (n: number | null) => n === null || Number.isSafeInteger(n) && n >= 0;
  valid(typeof value?.preview_id === 'string' && value.preview_id.trim() &&
    Array.isArray(value.groups) && value.groups.length > 0 && value.groups.every(row =>
      (row.channel === null || typeof row.channel === 'string') &&
      (row.amount === null || typeof row.amount === 'string' && /^-?\d+(\.\d+)?$/.test(row.amount)) &&
      count(row.uv) && count(row.orders)));
  return value;
}

function amount(value: string | null) {
  if (value === null) return '空白';
  const [integer, fraction] = value.split('.');
  return integer.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (fraction ? '.' + fraction : '');
}

function Trial({groups}: {groups: Group[]}) {
  return <div className="tb-totals" role="region" aria-label="试算结果" tabIndex={0}>
    <table>
      <thead><tr>
        <th scope="col">周报渠道</th><th scope="col">成交金额（元）</th>
        <th scope="col">UV（人）</th><th scope="col">成交订单（单）</th>
      </tr></thead>
      <tbody>{groups.map((row, i) => <tr key={i}>
        <th scope="row">{row.channel === null ? '未命中' : row.channel || '空白'}</th>
        <td>{amount(row.amount)}</td>
        <td>{row.uv?.toLocaleString('zh-CN') ?? '空白'}</td>
        <td>{row.orders?.toLocaleString('zh-CN') ?? '空白'}</td>
      </tr>)}</tbody>
    </table>
  </div>;
}

export function Rules({brand, sample, onDenied, suspended}: Props) {
  const [versions, setVersions] = useState<Version[]>([]);
  const [draft, setDraft] = useState<Rule[]>([]);
  const [trial, setTrial] = useState<{preview: Preview; input: Draft}>();
  const [unverified, setUnverified] = useState<Draft>();
  const [stale, setStale] = useState(false);
  const [progress, setProgress] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const active = useRef<AbortController | null>(null);
  const details = useRef<HTMLDetailsElement>(null);
  useLayoutEffect(() => {
    if (suspended) {
      setProgress('');
      return;
    }
    if (unverified) void act('verify');
    else if (details.current?.open && (!versions.length || stale)) void act('read');
    return () => { active.current?.abort(); active.current = null; };
  }, [suspended]);
  const current = versions[0];
  const rules = draft.filter(r => r.prefix || r.channel);
  const invalid = issue(rules);
  const changed = current && !same(rules, current.rules);
  const preview = trial && sample?.task_id === trial.input.task_id && trial.input.version === current?.version &&
    same(trial.input.rules, rules) ? trial.preview : undefined;
  const locked = suspended || !!progress || !!unverified || stale;

  function edit(index: number, field: keyof Rule, text: string) {
    const rows = draft.slice();
    rows[index] = {...(rows[index] ?? {prefix: '', channel: ''}), [field]: text};
    setDraft(rows);
    setTrial(undefined);
    setError('');
    setNotice('');
  }

  async function act(action: 'read' | 'preview' | 'publish' | 'verify') {
    if (active.current || suspended) return;
    const controller = new AbortController();
    const {signal} = controller;
    active.current = controller;
    setNotice('');
    setError('');
    let submitted = unverified;
    let conflict = false;
    try {
      if (action === 'preview') {
        if (invalid || !sample || !current || locked) return;
        setProgress('正在按所选周试算…');
        setTrial(undefined);
        const input = {task_id: sample.task_id, version: current.version, rules};
        const result = await request<Preview>(brand, '/rules/preview', signal, input);
        if (!signal.aborted) setTrial({preview: checkedPreview(result), input});
        return;
      }
      if (action === 'publish') {
        if (!trial || !preview || !changed || locked) return;
        submitted = trial.input;
        setUnverified(submitted);
        setProgress('正在启用规则…');
        setTrial(undefined);
        try {
          const result = await request<Versions>(brand, '/rules/publish', signal, {...submitted, preview_id: preview.preview_id});
          checkedVersions(result);
        } catch (e) {
          if (denied(e) || signal.aborted) throw e;
          if (e instanceof ApiError && e.status === 409) {
            conflict = true;
            submitted = undefined;
            setUnverified(undefined);
            setStale(true);
          }
          // Never replay a publish request. Resolve lost responses using the current version.
        }
      }
      setProgress(submitted ? '正在核对启用结果…' : '正在读取规则…');
      const result = checkedVersions(await request<Versions>(brand, '/rules', signal));
      if (signal.aborted) return;
      const latest = result[0];
      if (submitted && latest.version <= submitted.version) {
        setError('启用结果待确认，请稍后再核对。');
        return;
      }
      setVersions(result);
      setStale(false);
      setUnverified(undefined);
      if (conflict) {
        setError('上次试算已失效，未启用本次规则。已保留草稿，请重新试算。');
        return;
      }
      if (submitted && !same(latest.rules, submitted.rules)) {
        setError('当前规则已变更，草稿已保留。请核对最新版本后重新试算。');
        return;
      }
      if (!stale || !changed) setDraft(latest.rules);
      else setNotice('已保留草稿，请对照最新版本重新试算。');
      if (submitted) setNotice('已核实第 ' + latest.version + ' 版正在使用。历史周报保持原规则。');
    } catch (e) {
      if (signal.aborted) return;
      if (denied(e)) { onDenied(); return; }
      if (action === 'preview' && e instanceof ApiError && e.status === 409) {
        setStale(true);
        setError('当前规则已更新，请重新读取后再试算。');
      } else {
        setError(submitted ? '启用结果待确认，请稍后再核对。' :
          action === 'preview' ? '试算未完成，请核对所选周和前缀后再试。' : '暂时无法读取规则，请稍后重试。');
      }
    } finally {
      if (!signal.aborted) { active.current = null; setProgress(''); }
    }
  }

  const empty = {prefix: '', channel: ''};
  const rows = draft.length < 30 && draft.every(row => row.prefix || row.channel) ? [...draft, empty] : draft;
  return <details ref={details} className="tb-rules" onToggle={e => {
    if (e.currentTarget.open && !current) void act('read');
  }}>
    <summary>PAID 渠道分类规则</summary>
    {current && <>
      <p className="tb-note">{unverified || stale ? '上次核实为第 ' + current.version + ' 版。'
        : '第 ' + current.version + ' 版生效中。'}按下列顺序匹配渠道描述，采用第一条命中的规则。清空一行可移除该条。</p>
      <div className="tb-fields">
        <span>渠道描述前缀</span><span>周报渠道</span>
        {rows.flatMap((row, i) => (['prefix', 'channel'] as const).map(field =>
          <input key={i + field} type="text" disabled={locked} value={row[field]} maxLength={40}
            aria-label={'第 ' + (i + 1) + ' 条' + (field === 'prefix' ? '渠道描述前缀' : '周报渠道')}
            placeholder={i === draft.length ? field === 'prefix' ? '新增前缀' : '对应渠道' : ''}
            onChange={event => edit(i, field, event.target.value)}/>
        ))}
      </div>
      {invalid && <p role="alert">{invalid}</p>}
      {!sample ? <p className="tb-note">请先选择已有完整周报的一周，再试算分类结果。</p> : <>
        <div className="tb-line">
          <span className="tb-note">试算范围 {sample.start} 至 {sample.end}<br/>采用 {time(sample.created_at)} 创建的周报</span>
          <button className="dw-button" type="button" disabled={locked || !!invalid} onClick={() => void act('preview')}>试算规则</button>
        </div>
        {preview && <>
          <Trial groups={preview.groups}/>
          {changed ? <div className="tb-line">
            <span className="tb-note">仅对新建的 ToryBurch 周报生效，历史周报不变。</span>
            <button className="dw-button tb-primary" type="button" disabled={locked} onClick={() => void act('publish')}>确认启用规则</button>
          </div> : <p className="tb-note">试算使用的是当前生效的规则。</p>}
        </>}
      </>}
    </>}
    {(progress || notice) && <p role="status">{progress || notice}</p>}
    {error && <p role="alert">{error}{(unverified || !current || stale) &&
      <button className="tb-link" type="button" disabled={!!progress} onClick={() => void act(unverified ? 'verify' : 'read')}>
        {unverified ? '核对启用结果' : '重新读取规则'}
      </button>}</p>}
    {current && <details className="tb-versions">
      <summary>查看规则版本（{versions.length}）</summary>
      <ol>{versions.map(v => <li key={v.version}>
        <strong>第 {v.version} 版{v.version === current.version && !stale && !unverified && ' · 生效中'}</strong>
        <span className="tb-note">{v.created_at ? time(v.created_at) : '初始规则'}</span>
        <p>{v.rules.map(r => r.prefix + ' → ' + r.channel).join('、')}</p>
      </li>)}</ol>
    </details>}
  </details>;
}
