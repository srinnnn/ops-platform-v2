import {useEffect, useRef, useState} from 'react';
import {RitualsReviewError, ritualsReviewApi} from './api';
import {channelNames, channels} from './constants';
import {buildConfirmationReview, collectCandidates, formatMinorYuan, needsPageNote, parseDecimalFen, validatePdfs} from './standard';
import type {Candidate, Channel, ConfirmationReview, Decision, PageNotes, PageReview, Pages, ReviewDocument, Scope} from './types';

interface FormProps {
  scope: Scope;
  initialBatch: string;
  busy: boolean;
  onPrepare(files: File[], review: ConfirmationReview): void;
}

interface Draft {
  name: string;
  specification: string;
  amount: string;
  channels: Channel[];
  choice?: 'include' | 'exclude';
  reason: string;
}

function draftFor(item: Candidate): Draft {
  return {
    name: item.suggested_name ?? '', specification: item.suggested_specification ?? '',
    amount: item.suggested_price_minor == null ? '' : formatMinorYuan(item.suggested_price_minor),
    channels: [...channels], reason: '',
  };
}

function PagePreview({scope, file, page, note, onNote, reviewed, onReview}: {
  scope: Scope; file: File; page: PageReview; note: string; onNote(text: string): void;
  reviewed: boolean; onReview(): void;
}) {
  const [src, setSrc] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  const {employee, brandId} = scope;
  useEffect(() => {
    const controller = new AbortController();
    let url: string | undefined;
    ritualsReviewApi({employee, brandId}, controller.signal).renderPdfPage(file, page.page).then(blob => {
      if (controller.signal.aborted) return;
      url = URL.createObjectURL(blob);
      setSrc(url);
    }).catch(() => {
      if (!controller.signal.aborted) setError('无法读取原图，请检查网络后重新选择此页。');
    });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [employee, brandId, file, page.page]);

  const required = needsPageNote(page);
  return <div className="rituals-preview">
    <strong>第 {page.page} 页 · 识别到 {page.candidate_count} 条候选记录</strong>
    {error ? <p role="alert">{error}</p> : <>
      {!loaded && <p role="status">正在读取原图…</p>}
      {src && <img src={src} alt={file.name + ' 第 ' + page.page + ' 页原图'} onLoad={() => setLoaded(true)}
        onError={() => setError('原图无法显示，请重新选择此页。')}/>}
    </>}
    {required && <label>{page.text_chars === 0 ? '本页无文字层' : '本页含图片'}，请填写人工核对说明
      <textarea required rows={2} value={note} onChange={event => onNote(event.target.value)}/>
    </label>}
    <button type="button" className="dw-button" disabled={!loaded || !!error || reviewed || (required && !note.trim())}
      onClick={onReview}>{reviewed ? '已查看' : '标记本页已查看'}</button>
  </div>;
}

function CandidateFields({item, documents, draft, update}: {
  item: Candidate; documents: ReviewDocument[]; draft: Draft; update(draft: Draft): void;
}) {
  const {code} = item;
  const edit = (patch: Partial<Draft>) => update({...draft, choice: undefined, ...patch});
  return <fieldset className="rituals-card">
    <legend>款号 {code}</legend>
    {item.regions.map((region, i) => <p key={i} className="rituals-muted">
      {documents.find(doc => doc.sha256 === region.document_sha256)?.name} · 第 {region.page} 页　{region.text}
    </p>)}
    <div className="rituals-fields">
      <label>名称<input value={draft.name} onChange={event => edit({name: event.target.value})}/></label>
      <label>规格<input value={draft.specification} onChange={event => edit({specification: event.target.value})}/></label>
      <label>标准价（元）<input inputMode="decimal" placeholder="0.00" value={draft.amount}
        onChange={event => edit({amount: event.target.value})}/></label>
      <p className="rituals-muted">{item.suggested_price_minor == null ? '无唯一建议价，请按原图核对' :
        '建议价 ¥' + formatMinorYuan(item.suggested_price_minor)}</p>
    </div>
    <div className="rituals-line">核验渠道
      {channels.map(channel => <label key={channel}><input type="checkbox" checked={draft.channels.includes(channel)}
        onChange={event => edit({channels: event.target.checked ? [...draft.channels, channel] :
          draft.channels.filter(value => value !== channel)})}/>{channelNames[channel]}</label>)}
    </div>
    <div className="rituals-line">
      <label><input type="radio" name={'decision-' + code} checked={draft.choice === 'include'}
        onChange={() => edit({choice: 'include'})}/>已核对并纳入</label>
      <label><input type="radio" name={'decision-' + code} checked={draft.choice === 'exclude'}
        onChange={() => edit({choice: 'exclude'})}/>排除</label>
    </div>
    {draft.choice === 'exclude' && <label>排除原因<input value={draft.reason}
      onChange={event => update({...draft, reason: event.target.value})}/></label>}
  </fieldset>;
}

export default function RitualsStandardForm({scope, initialBatch, busy, onPrepare}: FormProps) {
  const [files, setFiles] = useState<File[]>([]);
  const [ranges, setRanges] = useState<string[]>([]);
  const [batchId, setBatch] = useState(initialBatch);
  const [documents, setDocuments] = useState<ReviewDocument[]>([]);
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [preview, setPreview] = useState<{sha: string; page: PageReview; request: number}>();
  const [scopeAttested, setAttested] = useState<Record<string, boolean>>({});
  const [reviewedPages, setReviewed] = useState<Pages>({});
  const [pageNotes, setNotes] = useState<PageNotes>({});
  const [error, setError] = useState('');
  const [inspecting, setInspecting] = useState(false);
  const inspection = useRef<AbortController | null>(null);
  useEffect(() => () => inspection.current?.abort(), []);

  function resetReview() {
    setDocuments([]);
    setPreview(undefined);
    setCandidates([]);
    setDrafts({});
    setReviewed({});
    setNotes({});
    setAttested({});
    setError('');
  }

  async function inspect() {
    if (inspection.current) return;
    const invalid = validatePdfs(files);
    if (invalid) return setError(invalid);
    const controller = new AbortController();
    inspection.current = controller;
    setInspecting(true);
    setError('');
    try {
      const docs = await ritualsReviewApi(scope, controller.signal).inspectPdfs(files, ranges);
      if (controller.signal.aborted) return;
      if (new Set(docs.map(doc => doc.sha256)).size !== docs.length) return setError('存在重复的 PDF，请移除后重新选择。');
      const items = collectCandidates(docs);
      setDrafts(Object.fromEntries(items.map(item => [item.code, draftFor(item)])));
      setCandidates(items);
      setDocuments(docs);
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure instanceof RitualsReviewError ? failure.message :
        '预解析失败，请核对网络和 PDF 后重试。');
    } finally {
      inspection.current = null;
      if (!controller.signal.aborted) setInspecting(false);
    }
  }

  function submit() {
    const decisions: Record<string, Decision> = {};
    for (const {code, regions} of candidates) {
      const draft = drafts[code];
      if (draft.choice === 'exclude') decisions[code] = {kind: 'exclude', reason: draft.reason};
      if (draft.choice === 'include') {
        const minor = parseDecimalFen(draft.amount);
        if (minor === null) return setError('请核对款号 ' + code + ' 的标准价，填写非负金额，最多两位小数。');
        decisions[code] = {kind: 'include', row: {
          code, name: draft.name.trim(), specification: draft.specification.trim(), price_minor: minor,
          channels: draft.channels, currency: 'CNY', price_field: 'base_sale_price', source_regions: regions,
          confirmation_note: '已核对并纳入',
        }};
      }
    }
    const {review, error} = buildConfirmationReview({
      batchId, documents, selectedPages: Object.fromEntries(documents.map(doc => [doc.sha256, doc.selected_pages])),
      scopeAttested, reviewedPages, pageNotes, candidateCodes: candidates.map(item => item.code), decisions,
    });
    setError(error);
    if (review) onPrepare(files, review);
  }

  return <fieldset className="rituals-form" disabled={busy || inspecting}>
    <legend>1　选择本期上新 PDF</legend>
    <p className="rituals-muted">1 至 10 份，每份最多 20 MiB，合计最多 25 MiB。预解析不归档。</p>
    <label>原始文件<input type="file" multiple accept=".pdf,application/pdf" onChange={event => {
      const next = Array.from(event.target.files ?? []);
      resetReview();
      setFiles(next);
      setRanges(next.map(() => ''));
      setError(validatePdfs(next));
    }}/></label>
    {files.map((file, i) => <label key={i}>{file.name} 的页码
      <input placeholder="如 1-3,5，留空选全部页" value={ranges[i]} onChange={event => {
        resetReview();
        setRanges(ranges.map((range, index) => index === i ? event.target.value : range));
      }}/>
    </label>)}
    {!documents.length && <button type="button" className="dw-button" disabled={!!validatePdfs(files)}
      onClick={inspect}>{inspecting ? '正在预解析…' : '预解析 PDF'}</button>}
    {documents.length > 0 && <>
      <h4>2　逐页复查原图</h4>
      {documents.map((doc, i) => {
        const sha = doc.sha256;
        const seen = reviewedPages[sha] ?? [];
        const current = preview?.sha === sha ? preview.page : null;
        return <section className="rituals-card" key={sha}>
          <strong>{doc.name}</strong>
          <p className="rituals-muted">共 {doc.page_count} 页，选中 {doc.selected_pages.length} 页，已查看 {seen.length} 页</p>
          <div className="rituals-line">{doc.page_reviews.map(page =>
            <button key={page.page} type="button" className="dw-button" aria-pressed={page.page === current?.page}
              onClick={() => setPreview({sha, page, request: (preview?.request ?? 0) + 1})}>第 {page.page} 页{seen.includes(page.page) ? ' ✓' : needsPageNote(page) ? ' · 需说明' : ''}</button>)}</div>
          {current && <PagePreview key={preview?.request} scope={scope} file={files[i]} page={current}
            note={pageNotes[sha]?.[current.page] ?? ''} reviewed={seen.includes(current.page)}
            onNote={text => {
              setNotes({...pageNotes, [sha]: {...pageNotes[sha], [current.page]: text}});
              setReviewed({...reviewedPages, [sha]: seen.filter(n => n !== current.page)});
            }}
            onReview={() => setReviewed({...reviewedPages, [sha]: [...seen, current.page]})}/>}
          <label><input type="checkbox" checked={!!scopeAttested[sha]}
            onChange={event => setAttested({...scopeAttested, [sha]: event.target.checked})}/>已确认选全本期上新涉及页码</label>
        </section>;
      })}
      <h4>3　逐款核对标准 · {candidates.length} 款</h4>
      {!candidates.length && <p role="alert">未识别到款号，请核对所选页码和 PDF 文字层。</p>}
      {candidates.map(item => <CandidateFields key={item.code} item={item} documents={documents} draft={drafts[item.code]}
        update={draft => setDrafts({...drafts, [item.code]: draft})}/>)}
      <label>批次编号<input placeholder="1 至 160 个字符，不含空白" value={batchId}
        onChange={event => setBatch(event.target.value)}/></label>
      <button type="button" className="dw-button rituals-primary" disabled={!candidates.length} onClick={submit}>确认并冻结标准</button>
    </>}
    {error && <p role="alert">{error}</p>}
  </fieldset>;
}
