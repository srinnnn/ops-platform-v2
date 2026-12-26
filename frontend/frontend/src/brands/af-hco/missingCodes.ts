import {retentionNotice} from './constants';

export interface SheetMissingCopyInput {
  missing_in_activity: readonly string[];
  complete: boolean;
  truncated?: boolean;
}
export interface SheetCopyState {
  canCopy: boolean;
  count: number;
  text: string;
  disabledReason: string;
}
export type ClipboardWriter = {writeText(value: string): Promise<void>};

export function formatMissingProductCodes(codes: readonly string[]): string {
  return codes.join('\n');
}

export function evaluateSheetCopyState(sheet: SheetMissingCopyInput, options?: {retentionState?: string}): SheetCopyState {
  const codes = sheet.missing_in_activity;
  let disabledReason = '';
  if (options?.retentionState === 'DETAIL_PRUNED') disabledReason = retentionNotice;
  else if (sheet.truncated) disabledReason = '本工作表商品清单已截断，暂不可一键复制';
  else if (!sheet.complete || !codes.every(code => typeof code === 'string' && code && !/[\r\n]/.test(code)))
    disabledReason = '本工作表核对结果未完整，暂不可一键复制';
  else if (!codes.length) disabledReason = '本工作表无缺少商品';
  return {canCopy: !disabledReason, count: codes.length, text: disabledReason ? '' : formatMissingProductCodes(codes), disabledReason};
}

export async function copyTextWithClipboard(text: string, clipboard?: ClipboardWriter): Promise<{ok: boolean; error?: string}> {
  try {
    await (clipboard ?? navigator.clipboard).writeText(text);
    return {ok: true};
  } catch {
    return {ok: false, error: '无法写入剪贴板，请全选下方商品编号并手动复制。'};
  }
}
