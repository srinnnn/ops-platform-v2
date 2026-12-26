import {useState} from 'react';
import {RapidoReviewError, saveBlob, validateWorkbook, type ReviewApi} from './api';
import {operationNames} from './constants';
import type {Run} from './recovery';
import type {ExcelOperation, FileRole, Task} from './types';

const names: Record<FileRole, string> = {
  processed: '加工表', rules: '规则表', original: '原始商品三列表', backend: '后台商品导出表',
  listing: '上架清单', price: '调价清单', commission: '分销比例', follow: '跟随规则', time: '调价时间表',
};
type Mode = ExcelOperation | 'generate';
const forms: Record<Mode, {required: FileRole[]; optional: FileRole[]}> = {
  generate: {required: ['original', 'rules'], optional: []},
  listing_before: {required: ['processed', 'rules'], optional: ['original']},
  listing_after: {required: ['backend'], optional: ['listing', 'price', 'commission', 'follow']},
  price: {required: ['backend'], optional: ['price', 'time']},
};

function followMapping(text: string) {
  const pairs = new Map<string, string>();
  for (const line of text.trim().split(/\r?\n/)) {
    const [code, value, extra] = line.split(/[=＝]/).map(part => part.trim());
    if (!code || !value || extra != null || pairs.has(code)) {
      throw new RapidoReviewError('跟随规则请每行填写一组“编码=含义”，编码不可重复。');
    }
    pairs.set(code, value);
  }
  return JSON.stringify(Object.fromEntries(pairs));
}

interface Props {run: Run; onTask: (task: Task) => void; canUpload: boolean}
function ExcelForm({mode, run, onTask, canUpload}: Props & {mode: Mode}) {
  const [generated, setGenerated] = useState<Awaited<ReturnType<ReviewApi['generate']>>>();
  const [files, setFiles] = useState<Partial<Record<FileRole, File>>>({});
  const {required, optional} = forms[mode];
  const before = mode === 'generate' || mode === 'listing_before';
  const title = mode === 'generate' ? '生成导入商品表' : before ? '上架前商品信息复核' : operationNames[mode];

  function submit(form: HTMLFormElement) {
    const sizeMode = form.elements.namedItem('size_mode') as HTMLSelectElement | null;
    const mapping = form.elements.namedItem('mapping') as HTMLTextAreaElement | null;
    run(mode === 'generate' ? '正在生成商品表…' : '正在上传并复核…', async api => {
      if (!before && !optional.some(role => files[role])) {
        throw new RapidoReviewError('除后台商品导出表外，请至少选择一份核对依据。');
      }
      const body = new FormData();
      if (sizeMode) body.set('size_mode', sizeMode.value);
      if (mapping) body.set('mapping', followMapping(mapping.value));
      for (const role of [...required, ...optional]) {
        const file = files[role];
        if (!file) {
          if (required.includes(role)) throw new RapidoReviewError('请选择' + names[role] + '。');
          continue;
        }
        validateWorkbook(file);
        body.set(role, file);
      }
      if (mode === 'generate') {
        const output = await api.generate(body);
        api.signal.throwIfAborted();
        setGenerated(output);
      } else {
        onTask(await api.reviewExcel(mode, body, crypto.randomUUID()));
      }
    });
  }

  function input(role: FileRole) {
    return <label key={role}>{mode === 'price' && role === 'price' ? '价格更新表' : names[role]}
      {mode === 'listing_before' && role === 'original' && '（可选）'}
      <input type="file" accept=".xlsx" name={role} required={required.includes(role)}
        onChange={event => setFiles({...files, [role]: event.target.files?.[0]})}/>
    </label>;
  }

  return <form className="rr-card" aria-label={title} onChange={() => setGenerated(undefined)}
    onSubmit={event => { event.preventDefault(); submit(event.currentTarget); }}>
    <h4>{title}</h4>
    {mode === 'generate' && <p>原表需包含商品编码、标题、吊牌价三列。生成的 12 列商品表仅供本次下载，不留档。</p>}
    {mode === 'price' && <p>按款号核对每个 SKU 的价格，促销起止时间精确到分钟。</p>}
    <div className="rr-grid">
      {required.map(input)}
      {before && <label>尺码模式<select name="size_mode"><option value="new">新尺码</option><option value="old">旧尺码</option></select></label>}
    </div>
    {!before && <p>核对依据（至少上传一份）</p>}
    <div className="rr-grid">{optional.map(input)}</div>
    {files.follow && <label>跟随规则映射（每行一组，编码=含义）
      <textarea name="mapping" defaultValue="1=跟随规则" rows={3}/>
    </label>}
    {mode !== 'generate' && !canUpload && <p>当前账号缺少文件上传权限，请联系管理员开通。</p>}
    <button className="dw-button rr-primary" type="submit" disabled={mode !== 'generate' && !canUpload}>
      {mode === 'generate' ? '生成导入商品表' : '提交复核'}
    </button>
    {generated && <section>
      <p role="status">已生成 {generated.count} 行，另有 {generated.issues.length} 项需确认。</p>
      {!!generated.issues.length && <ul className="rr-scroll">{generated.issues.map((item, index) =>
        <li key={index}>{item.sheet} 第 {item.row} 行 · {item.sku} · {item.field}　{item.reason}</li>)}</ul>}
      <button className="dw-button" type="button" onClick={() => saveBlob(generated.blob, '生成商品信息.xlsx')}>下载导入商品表 .xlsx</button>
    </section>}
  </form>;
}

export default function RapidoExcelPanels({operation, ...props}: Props & {operation: ExcelOperation}) {
  return <>
    <p>请使用 .xlsx 文件，每份不超过 10 MiB。</p>
    {operation === 'listing_before' && <ExcelForm mode="generate" {...props}/>}
    <ExcelForm key={operation} mode={operation} {...props}/>
  </>;
}
