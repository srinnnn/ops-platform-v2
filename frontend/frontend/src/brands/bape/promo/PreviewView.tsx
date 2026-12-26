import {useState, type ReactNode} from 'react';
import {kinds, type Preview} from './api';

const states: Record<string, string> = {
  ADDED: '新增', UNCHANGED: '不变', REMOVED: '移除', CHANGED: '变更', CHANGE: '变更',
  BLOCKED: '请核对', UNKNOWN: '待核实',
};

function Table<T>({columns, data, cells}: {columns: string[]; data: T[]; cells: (item: T) => ReactNode[]}) {
  const [page, setPage] = useState(0);
  const count = Math.ceil(data.length / 50);
  return <>
    <div className="bape-scroll"><table>
      <thead><tr>{columns.map(col => <th scope="col" key={col}>{col}</th>)}</tr></thead>
      <tbody>{data.slice(page * 50, page * 50 + 50).map((item, i) =>
        <tr key={i}>{cells(item).map((cell, j) => <td key={j}>{cell ?? '—'}</td>)}</tr>)}</tbody>
    </table></div>
    {count > 1 && <div className="bape-actions">
      <button className="dw-button" type="button" disabled={!page} onClick={() => setPage(page - 1)}>上一页</button>
      第 {page + 1} / {count} 页
      <button className="dw-button" type="button" disabled={page + 1 >= count} onClick={() => setPage(page + 1)}>下一页</button>
    </div>}
  </>;
}

const time = (value: string) => value.replace('T', ' ').replace('+08:00', '');

export default function PreviewView({result}: {result: Preview}) {
  const {rules, kind, name, rows, issues, summary, navigation, delta} = result;
  return <section>
    <h4>{name} · {kinds[kind]}</h4>
    <p>原表 {summary.input_rows} 行 · 资料核对时间 {time(result.observed_at)}（北京时间）</p>
    {issues.length > 0 && <>
      <p role="alert">有 {issues.length} 个问题阻止生成，请修正原表后重新选择。</p>
      <Table columns={['原表行', '商品或分区', '标签', '处理建议']} data={issues}
        cells={item => [item.source_row, item.plu ?? item.code ?? item.zone, item.banner, item.message]}/>
    </>}
    {rules && <>
      <h4>券规则</h4>
      <p>非公开太阳码 · 整款全部规格 · 发行 {rules.quantity} 张 · 每人限领 {rules.per_person} 张
        {rules.channel && (rules.channel === 'MINI_PROGRAM' ? ' · 小程序' : ' · 线下门店')}</p>
      <p>领取 {time(rules.claim.start)} 至 {time(rules.claim.end)}<br/>
        付款 {time(rules.use.start)} 至 {time(rules.use.end)}</p>
      <Table data={rules.tiers} columns={['门槛', '优惠']} cells={tier => [
        tier.threshold + (rules.unit === 'COUNT' ? ' 件' : ' 元'),
        rules.benefit === 'REDUCTION' ? '减 ' + tier.value + ' 元' : tier.value + ' 折']}/>
      <h4>参活差异</h4>
      {rules.replace_activity && <p>替换活动 {rules.replace_activity} · 原版本 {result.previous_version ?? '未核实'}</p>}
      {delta && <p>新增 {summary.added} 款 · 保留 {summary.unchanged} 款 · 移除 {summary.removed} 款。导入表包含全部参活商品。</p>}
      <Table columns={['原表行', '商品编码', '变化']} data={rows} cells={r => [r.source_row, r.plu, states[r.state]]}/>
      {!!delta?.removed.length && <Table columns={['移除的商品编码']} data={delta.removed} cells={code => [code]}/>}
    </>}
    {kind === 'SALE' && <>
      <h4>专区商品 · 变更 {summary.changed_products} 款</h4>
      <Table columns={['原表行', '商品编码', '分区', '小类', '原标签', '新标签', '原售价', '目标售价', '变化']}
        data={rows} cells={r => [r.source_row, r.plu, r.zone, r.subcategory, r.before_banners?.join('、') || '—',
          r.after_banners?.join('、'), r.current_price, r.target_price, states[r.state]]}/>
      <h4>导航配置</h4>
      <Table columns={['分区', '标签', '原链接', '新标题', '微信图片', '显示', '新链接', '变化']} data={navigation ?? []}
        cells={r => [r.zone, r.banner, r.before?.link, r.after?.title, r.after?.image_ref,
          r.after && (r.after.visible ? '是' : '否'), r.after?.link, states[r.state]]}/>
    </>}
    {kind === 'PRICE' && <>
      <h4>直降差异 · 变更 {summary.changed_skus} 个 SKU</h4>
      <Table columns={['原表行', '商品编码', 'SKU 编码', '吊牌价', '原售价', '目标售价', '差额', '变化']}
        data={rows} cells={r => [r.source_row, r.product_code, r.sku_code, r.tag_price, r.current_price,
          r.target_price, r.difference, states[r.state]]}/>
    </>}
  </section>;
}
