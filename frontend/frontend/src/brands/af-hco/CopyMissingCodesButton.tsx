import {useMemo, useState} from 'react';
import {copyTextWithClipboard, evaluateSheetCopyState, type ClipboardWriter} from './missingCodes';

interface Props {
  sheetName: string;
  missingCodes: readonly string[];
  missingCount?: number;
  complete: boolean;
  truncated?: boolean;
  retentionState?: string;
  clipboard?: ClipboardWriter;
}

export default function CopyMissingCodesButton({sheetName, missingCodes, missingCount, complete, truncated, retentionState, clipboard}: Props) {
  const state = useMemo(() => evaluateSheetCopyState(
    {missing_in_activity: missingCodes, complete, truncated}, {retentionState}
  ), [missingCodes, complete, truncated, retentionState]);
  const [feedback, setFeedback] = useState<{sheetName: string; text: string; ok: boolean; error?: string}>();
  const current = state.canCopy && feedback?.sheetName === sheetName && feedback.text === state.text && feedback;
  async function copy() {
    setFeedback(undefined);
    const result = await copyTextWithClipboard(state.text, clipboard);
    setFeedback({sheetName, text: state.text, ...result});
  }
  return <div className="af-copy">
    <button type="button" disabled={!state.canCopy} onClick={copy} title={state.disabledReason || sheetName}>
      复制活动中缺少的商品编号（{state.canCopy ? state.count : missingCount ?? state.count} 个）
    </button>
    {state.disabledReason && <small>{state.disabledReason}</small>}
    {current && (current.ok ? <span role="status">已复制 {state.count} 个商品编号</span> : <>
      <span role="alert">{current.error}</span>
      <textarea aria-label={sheetName + '缺少的商品编号'} readOnly value={state.text} rows={4} onFocus={e => e.currentTarget.select()}/>
    </>)}
  </div>;
}
