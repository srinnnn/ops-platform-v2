import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
    confirmOperation, getOperation, listOperations, operationReceiptsChanged,
    type AcknowledgementMode, type OperationReceipt,
} from '../api/operations';
import ActionButton from '../ui/StatefulButton.jsx';

const states = {
    PENDING: '正在处理',
    UNKNOWN: '结果待核实',
    COMMITTED: '已保存',
    NOT_APPLIED: '已确认未生效',
};

function confirmationText(row: OperationReceipt) {
    if (row.acknowledgement_mode === 'OBJECT_VERIFIED') return '对象已核验';
    if (row.acknowledgement_mode === 'OUTCOME_ACKNOWLEDGED') return '已知悉操作结果';
    return '未确认';
}

function failureText(error: unknown) {
    return error instanceof Error ? error.message : '暂时无法读取操作记录。';
}

export default function OperationReceiptsPage({ employeeId }: { employeeId: string }) {
    const [view, setView] = useState<'open' | 'recent'>('open');
    const [rows, setRows] = useState<OperationReceipt[]>([]);
    const [next, setNext] = useState<string | null>(null);
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState<string | null>(null);
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const list = useRef<AbortController | null>(null);
    const action = useRef<AbortController | null>(null);

    const read = useCallback(async (cursor: string | null = null) => {
        list.current?.abort();
        const request = new AbortController();
        list.current = request;
        setLoading(true);
        setError('');
        try {
            const page = await listOperations(employeeId, view, cursor, request.signal);
            if (request.signal.aborted) return;
            setRows(current => cursor ? [...current, ...page.items.filter(row => !current.some(known => known.operation_id === row.operation_id))] : page.items);
            setNext(page.next_cursor);
            if (!cursor && view === 'open') window.dispatchEvent(new Event(operationReceiptsChanged));
        } catch (err) {
            if (!request.signal.aborted) setError(failureText(err));
        } finally {
            if (!request.signal.aborted) setLoading(false);
        }
    }, [employeeId, view]);

    useEffect(() => {
        void read();
        return () => list.current?.abort();
    }, [read]);
    useEffect(() => () => action.current?.abort(), [employeeId]);

    async function confirm(row: OperationReceipt, mode: AcknowledgementMode) {
        if (action.current) return;
        const request = new AbortController();
        action.current = request;
        setBusy(row.operation_id);
        setError('');
        setNotice('');
        let resolved: OperationReceipt | undefined;
        try {
            resolved = await confirmOperation(employeeId, row.operation_id, mode, request.signal);
        } catch (err) {
            if (request.signal.aborted) return;
            // A lost confirmation response may conceal an already persisted
            // result. Read it back without resending the PUT.
            try {
                const current = await getOperation(employeeId, row.operation_id, request.signal);
                if (current.acknowledgement_state === 'ACKNOWLEDGED') resolved = current;
                else if (!request.signal.aborted) {
                    setRows(known => known.map(item => item.operation_id === current.operation_id ? current : item));
                }
            } catch { /* Retain the last known read-only state. */ }
            if (!resolved && !request.signal.aborted) setError(failureText(err));
        } finally {
            action.current = null;
            if (!request.signal.aborted) setBusy(null);
        }
        if (resolved && !request.signal.aborted) {
            await read();
            if (!request.signal.aborted) {
                setNotice(confirmationText(resolved));
                if (view === 'recent') window.dispatchEvent(new Event(operationReceiptsChanged));
            }
        }
    }

    return <section className="admin-page operations-page">
        <header><h1>我的操作</h1><p>查看最近提交的操作，以及需要你确认的结果。</p></header>
        <div className="admin-toolbar operations-toolbar" aria-label="操作记录视图">
            <button type="button" aria-pressed={view === 'open'} disabled={busy !== null} onClick={() => { if (view !== 'open') { setRows([]); setNext(null); setView('open'); } }}>待核验</button>
            <button type="button" aria-pressed={view === 'recent'} disabled={busy !== null} onClick={() => { if (view !== 'recent') { setRows([]); setNext(null); setView('recent'); } }}>近期记录</button>
            <button type="button" disabled={loading || busy !== null} onClick={() => void read()}>刷新记录</button>
        </div>
        {error && <p role="alert">{error}</p>}
        {notice && <p role="status">{notice}</p>}
        {loading && <p role="status">正在读取操作记录…</p>}
        {!loading && !error && rows.length === 0 && <div className="operations-empty" role="status">
            <h2>{view === 'open' ? '暂无待核验操作' : '暂无近期操作记录'}</h2>
            <p>{view === 'open' ? '需要核验或确认的结果会列在这里。' : '在中台完成的操作会显示在这里。'}</p>
        </div>}
        {rows.length > 0 && <ul aria-label="本人操作记录">
            {rows.map(row => <li key={row.operation_id}>
                <p><strong>{states[row.state]}</strong> · {confirmationText(row)} · <time dateTime={row.created_at}>{new Date(row.created_at).toLocaleString('zh-CN')}</time></p>
                <p>记录编号 {row.operation_id}</p>
                {row.result_ref && <p>业务对象 {row.result_ref.id}</p>}
                {row.acknowledged_at && <p>确认时间 <time dateTime={row.acknowledged_at}>{new Date(row.acknowledged_at).toLocaleString('zh-CN')}</time></p>}
                {row.available_acknowledgement_mode === 'OBJECT_VERIFIED' && <ActionButton icon={null} busy={busy === row.operation_id} disabled={busy !== null || loading} onClick={() => void confirm(row, 'OBJECT_VERIFIED')}>核验并确认</ActionButton>}
                {row.available_acknowledgement_mode === 'OUTCOME_ACKNOWLEDGED' && <ActionButton icon={null} busy={busy === row.operation_id} disabled={busy !== null || loading} onClick={() => void confirm(row, 'OUTCOME_ACKNOWLEDGED')}>确认已知悉结果</ActionButton>}
            </li>)}
        </ul>}
        {next && <button type="button" disabled={loading || busy !== null} onClick={() => void read(next)}>下一页</button>}
    </section>;
}
