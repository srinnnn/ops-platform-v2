import {useState, type FormEvent} from 'react';
import {RapidoReviewError, saveBlob, unknownResult, type ReviewApi} from './api';
import {rapidoCollector} from './collector';
import {retentionMessage} from './constants';
import {createOnce, recover, standardFingerprint, type Run, type StartReview} from './recovery';
import type {Activity, Comparison, Coverage, ManualStandard, Preview, ReviewResult, StandardContent, StandardVersion} from './types';

const coverageLabel = {RAPIDO: '仅 RAPIDO', RAPIDO_BEANPOLE: 'RAPIDO + BEANPOLE'};
const kindLabel = {AMOUNT_OFF: '满减', QUANTITY_DISCOUNT: '满件折'};
const period = (value: string) => value.replace('T', ' ').replace(/\+08:00$/, '');

export function StandardView({content, coverage}: {content: StandardContent; coverage: Coverage}) {
  const {standard, exclusion, excluded_codes} = content;
  const amount = standard.kind === 'AMOUNT_OFF';
  return <dl className="rr-facts">
    <div><dt>适用品牌</dt><dd>{coverageLabel[coverage]}</dd></div>
    <div><dt>活动时间</dt><dd>{period(standard.starts_at)} 至 {period(standard.ends_at)}（北京时间）</dd></div>
    <div><dt>优惠阶梯</dt><dd>{standard.tiers.map((tier, i) =>
      <div key={i}>满 {tier.threshold}{amount ? ' 元减 ' : ' 件打 '}{tier.value}{amount ? ' 元' : ' 折'}</div>)}</dd></div>
    <div><dt>参加货号</dt><dd>{standard.scope === 'ALL' ? '全部商品' : standard.codes.join('、')}</dd></div>
    <div><dt>排除货号</dt><dd>{exclusion === 'LIST' ? excluded_codes.join('、') : exclusion === 'NONE' ? '无排除' : '未确认'}</dd></div>
  </dl>;
}

export function PromotionReport({result, comparison}: {result: ReviewResult; comparison: Comparison}) {
  const actual = result.inspection?.actual;
  const brands = result.brand_counts;
  return <>
    {actual && <details open={!comparison.brand_check}>
      <summary>商家活动实况 · {kindLabel[actual.kind]}</summary>
      <dl className="rr-facts">
        <div><dt>活动时间</dt><dd>{period(actual.starts_at)} 至 {period(actual.ends_at)}</dd></div>
        <div><dt>阶梯</dt><dd>{actual.tiers.map((tier, i) => <div key={i}>满 {tier.threshold}
          {actual.kind === 'AMOUNT_OFF' ? ' 元减 ' + tier.value + ' 元' : ' 件打 ' + tier.value + ' 折'}</div>)}</dd></div>
        <div><dt>商品范围</dt><dd>{actual.scope === 'ALL' ? '全部商品' : actual.codes.join('、')}</dd></div>
        {result.inspection?.checks.map(check => <div key={check.label}><dt>{check.label}</dt><dd>{check.actual}</dd></div>)}
        {brands && <div><dt>品牌统计</dt><dd>RAPIDO {brands.rapido} · BEANPOLE {brands.beanpole} · BEANPOLE SPORT {brands.sport}
          {' · 待核实 ' + brands.unknown}{!brands.verified && '（未全部核实）'}</dd></div>}
      </dl>
    </details>}
    {!!comparison.differences?.length && <div className="rr-scroll" tabIndex={0}>
      <table aria-label="设置与阶梯差异"><thead><tr><th>核对项</th><th>定稿标准</th><th>商家设置</th></tr></thead>
        <tbody>{comparison.differences.map((item, index) =>
          <tr key={index}><td>{item.field}</td><td>{String(item.expected ?? '—')}</td><td>{String(item.actual ?? '—')}</td></tr>)}</tbody>
      </table>
    </div>}
    <dl className="rr-facts">
      {Object.entries({少选货号: comparison.missing_codes, 多选货号: comparison.extra_codes,
        应排除却已选: comparison.excluded_selected}).map(([label, codes]) => <div key={label}>
          <dt>{label}</dt><dd>{codes?.join('、') || '未列出'}</dd>
        </div>)}
      <div><dt>品牌核查</dt><dd>{comparison.brand_check || 'RAPIDO / BEANPOLE 品牌归属待核实'}</dd></div>
      <div><dt>排除核查</dt><dd>{comparison.exclusion_check || '待核实'}</dd></div>
    </dl>
    {comparison.issues?.map((issue, i) => <p className="rr-warning" key={i}>待核原因 · {issue}</p>)}
  </>;
}

function manualInput(form: HTMLFormElement, scope: Activity, coverage: Coverage): ManualStandard {
  const data = new FormData(form);
  const get = (name: string) => String(data.get(name) ?? '').trim();
  const time = (name: string) => {
    const text = get(name).replace(/\.0+$/, '');
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d)?$/.test(text)) {
      throw new RapidoReviewError('活动时间请精确到秒，不要填写毫秒。');
    }
    return text + (text.length === 16 ? ':00' : '') + '+08:00';
  };
  const codes = (name: string) => get(name).split(/[\s,，、]+/).filter(Boolean);
  const tiers = get('tiers').split(/\r?\n/).map(line => {
    const values = line.trim().split(/[\s,，]+/);
    if (values.length !== 2 || values.some(v => !/^\d+(\.\d+)?$/.test(v))) {
      throw new RapidoReviewError('每行请填一档，用空格分隔门槛与优惠，两项都要填数字。');
    }
    return {threshold: values[0], value: values[1]};
  });
  const excluded_codes = codes('exclusions');
  const included = codes('codes');
  const excluded = new Set(excluded_codes);
  if (included.some(code => excluded.has(code))) throw new RapidoReviewError('参加与排除货号有重复，请核对。');
  return {scope, coverage, tiers, codes: included, product_scope: included.length ? 'SELECTED' : 'ALL',
    starts_at: time('start'), ends_at: time('end'), exclusion: excluded_codes.length ? 'LIST' : 'NONE', excluded_codes};
}

async function readVersions(api: ReviewApi, ruleId: string) {
  const versions = await api.standards(ruleId);
  if (versions[0] && !versions[0].content) versions[0] = await api.readStandard(versions[0]);
  return versions;
}

function VersionContent({item}: {item: StandardVersion}) {
  if (item.retention_state === 'DETAIL_PRUNED') return <p>{retentionMessage}</p>;
  if (item.content) return <StandardView content={item.content} coverage={item.coverage}/>;
  return <p>正在核对该版本的定稿内容…</p>;
}

interface Props {employee: string; run: Run; start: StartReview}
function ActivityPanel({scope, employee, run, start, versions, setVersions}: Props & {
  scope: Activity; versions: StandardVersion[]; setVersions: (items: StandardVersion[]) => void;
}) {
  const [coverage, setCoverage] = useState<Coverage>(versions[0]?.coverage ?? 'RAPIDO');
  const [preview, setPreview] = useState<Preview>();
  const [file, setFile] = useState<File>();
  const amount = scope.kind === 'AMOUNT_OFF';
  const latest = versions[0];
  function previewManual(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    setPreview(undefined);
    run('正在预览手工标准…', async api => {
      setPreview(await api.previewManual(manualInput(form, scope, coverage)));
    });
  }
  function confirm() {
    if (!preview) return;
    run('正在确认新版本…', async api => {
      const {content, standard_sha256, next_version: expected_version} = preview;
      try {
        const fingerprint = standardFingerprint(scope.rule_id, expected_version, standard_sha256);
        const record = await createOnce(api, employee, 'promotion_standard', fingerprint, async key => {
          const saved = await api.confirm({scope, coverage, content, standard_sha256, expected_version}, key);
          if (saved.version !== expected_version || saved.standard_sha256 !== standard_sha256) {
            throw new RapidoReviewError(unknownResult);
          }
          return saved;
        });
        setPreview(undefined);
        setVersions([record, ...versions.filter(item => item.version !== record.version)]);
      } catch (error) {
        if (error instanceof RapidoReviewError && error.code === 'STANDARD_VERSION_CONFLICT') {
          setPreview(undefined);
          setVersions(await readVersions(api, scope.rule_id));
        } else if (!(error instanceof RapidoReviewError && (error.status === 422 || error.code === 'CSRF_REQUIRED'))) {
          api.signal.throwIfAborted();
          const {selected} = await recover(api, employee);
          if (selected?.operation === 'promotion_standard' && selected.standard_sha256 === standard_sha256 &&
              selected.version === expected_version) {
            setVersions(await readVersions(api, scope.rule_id));
            setPreview(undefined);
            return;
          }
        }
        throw error;
      }
    }, true);
  }
  return <>
    <section className="rr-card">
      <h4>标准配置 · {kindLabel[scope.kind]} · 编号 {scope.rule_id}</h4>
      <div onChange={() => setPreview(undefined)}>
        <label>适用品牌<select value={coverage} onChange={event => setCoverage(event.target.value as Coverage)}>
          <option value="RAPIDO">仅 RAPIDO</option><option value="RAPIDO_BEANPOLE">RAPIDO + BEANPOLE</option>
        </select></label>
        <button className="dw-button" type="button" onClick={() => run('正在下载模板…', async api => {
          const blob = await api.template(scope, coverage);
          api.signal.throwIfAborted();
          saveBlob(blob, '常规促销定稿-' + scope.rule_id + '.xlsx');
        })}>下载本场定稿模板 .xlsx</button>
        <label>本场定稿文件（最大 2 MiB）<input type="file" accept=".xlsx"
          onChange={event => setFile(event.target.files?.[0])}/></label>
        <button className="dw-button" type="button" disabled={!file} onClick={() => file && run('正在预览定稿文件…', async api => {
          setPreview(undefined);
          setPreview(await api.previewFile(scope, coverage, file));
        })}>上传定稿 .xlsx 预览</button>
        <details><summary>手工填写标准</summary>
          <form onSubmit={previewManual}>
            <div className="rr-grid">
              <label>开始时间（北京）<input required type="datetime-local" step="1" name="start" defaultValue={scope.starts_at.replace(' ', 'T')}/></label>
              <label>结束时间（北京）<input required type="datetime-local" step="1" name="end" defaultValue={scope.ends_at.replace(' ', 'T')}/></label>
            </div>
            <label>{amount ? '满减阶梯（满多少元 减多少元）' : '满件折阶梯（满几件 打几折）'}
              <textarea required name="tiers" rows={3} placeholder={amount ? '300 50' : '2 8.5'}/>
            </label>
            <p>每行填写一档，两个数字用空格分隔，门槛从小到大排列。货号用空格或换行分隔。</p>
            <div className="rr-grid">
              <label>参加货号（留空为全部商品）<textarea rows={3} name="codes"/></label>
              <label>排除货号（留空为无排除）<textarea rows={3} name="exclusions"/></label>
            </div>
            <button type="submit" className="dw-button">手工填写预览</button>
          </form>
        </details>
      </div>
      {preview && <section>
        <h4>待确认标准 · 第 {preview.next_version} 版</h4>
        <StandardView content={preview.content} coverage={coverage}/>
        <p>确认后此版本不可修改。如需调整，请另行确认新版本。</p>
        <button type="button" className="dw-button rr-primary" onClick={confirm}>确认生成新版本</button>
      </section>}
      <details><summary>历史版本（{versions.length}）</summary>
        {versions.map(item => <details key={item.version} onToggle={event => {
          if (!event.currentTarget.open || item.content || item.retention_state === 'DETAIL_PRUNED') return;
          run('正在读取历史版本…', async api => {
            const detail = await api.readStandard(item);
            setVersions(versions.map(version => version.task_id === item.task_id ? detail : version));
          });
        }}>
          <summary>第 {item.version} 版 · {coverageLabel[item.coverage]}</summary>
          <VersionContent item={item}/>
        </details>)}
      </details>
    </section>
    <section className="rr-card">
      <h4>只读复查</h4>
      {latest ? <><strong>最新已确认标准 · 第 {latest.version} 版</strong>
        <VersionContent item={latest}/></> :
        <p>本场尚无已确认标准。取数仅展示商家实况，无法判断是否符合标准。</p>}
      {preview && <p>预览尚未确认，本次复查不会使用预览内容。</p>}
      <button type="button" className="dw-button rr-primary" onClick={() => start({scope})}>取数并复查</button>
    </section>
  </>;
}

export default function RapidoPromotionPanel(props: Props) {
  const [activities, setActivities] = useState<Activity[]>();
  const [scope, setScope] = useState<Activity>();
  const [versions, setVersions] = useState<StandardVersion[]>();
  const {run} = props;
  function readList() {
    setScope(undefined);
    setVersions(undefined);
    setActivities(undefined);
    run('正在读取常规促销活动…', async api => {
      await rapidoCollector.preflight(api.signal);
      setActivities(await rapidoCollector.listPromotions(api.signal));
    });
  }
  function select(ruleId: string) {
    const selected = activities?.find(item => item.rule_id === ruleId);
    setScope(selected);
    setVersions(undefined);
    if (selected) run('正在核对本场标准版本…', async api => setVersions(await readVersions(api, selected.rule_id)));
  }
  return <>
    <p>通过 Chrome 插件只读获取三星法绅商家后台的常规促销活动、已选货号和品牌归属，不修改活动。</p>
    <button className="dw-button" type="button" onClick={readList}>
      {activities ? '刷新常规促销活动列表' : '读取常规促销活动列表'}
    </button>
    {activities && (activities.length ? <label>按活动编号选场
      <select value={scope?.rule_id ?? ''} onChange={event => select(event.target.value)}>
        <option value="">请选择活动</option>
        {activities.map(item => <option key={item.rule_id} value={item.rule_id}>
          {item.rule_id} · {item.name} · {kindLabel[item.kind]}
        </option>)}
      </select>
    </label> : <p>未找到满减或满件折活动，请核对商家后台。</p>)}
    {scope && versions && <ActivityPanel key={scope.rule_id} {...props} scope={scope} versions={versions} setVersions={setVersions}/>}
  </>;
}
