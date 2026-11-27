import React from 'react';

type Row = Record<string, any>;
const display = (v: any): string => v === null || v === undefined ? '—' : typeof v === 'boolean' ? (v ? '是' : '否') : Array.isArray(v) ? v.map(x => typeof x === 'object' ? `${x.module_id} / ${x.application_id} / ${x.action}` : String(x)).join('、') : typeof v === 'object' ? '已关联详情' : String(v);
export default function AdminTable({ rows, columns, actions, renderCell }: {
    rows: Row[];
    columns: [
        string,
        string
    ][];
    actions?: (row: Row) => React.ReactNode;
    renderCell?: (key: string, row: Row) => React.ReactNode;
}) { return <div className="admin-table-scroll"><table><thead><tr>{columns.map(([key, title]) => <th scope="col" key={key}>{title}</th>)}{actions && <th scope="col">操作</th>}</tr></thead><tbody>{rows.map((row, i) => <tr key={`${row.receipt_id || row.grant_id || row.employee_id || row.role_id || row.application_id || row.brand_id || row.field || 'row'}:${i}`}>{columns.map(([key]) => <td key={key}>{renderCell?.(key,row) ?? display(row[key])}</td>)}{actions && <td>{actions(row)}</td>}</tr>)}</tbody></table>{!rows.length && <p className="admin-empty">当前没有记录。</p>}</div>; }
