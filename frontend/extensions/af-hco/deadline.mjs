export function isValidShanghaiWallTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value) ||
      value.startsWith('0000')) return false;
  // Round-trip the components without using the workstation's time zone.
  const iso = value.replace(' ', 'T') + '.000Z';
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) && date.toISOString() === iso;
}

export function isValidShanghaiOffsetTime(value) {
  return typeof value === 'string' && value.endsWith(' +0800') &&
    isValidShanghaiWallTime(value.slice(0, -6));
}

export function resolveScheduledClose(listRow, detailInfo) {
  const original_end = isValidShanghaiWallTime(detailInfo?.endTime) ? detailInfo.endTime : null;
  const uncertain = reason => ({
    deadline_status: 'UNCONFIRMED', reason, original_end, effective_end: null, timing_end: null
  });
  if (!listRow?.bizId || listRow.bizId !== detailInfo?.bizId ||
      [listRow, detailInfo].some(row => row.cusServiceId != null && row.cusServiceId !== row.bizId)) {
    return uncertain('ID_MISMATCH');
  }
  const {beginTime, timingEndTime} = detailInfo;
  if (!original_end || !isValidShanghaiWallTime(beginTime) || beginTime > original_end ||
      listRow.beginTime !== beginTime + ' +0800' || listRow.endTime !== original_end + ' +0800') {
    return uncertain('WINDOW_MISMATCH');
  }
  if (timingEndTime == null && listRow.timingEndTime == null) {
    return {deadline_status: 'ORIGINAL', effective_end: original_end, original_end, timing_end: null};
  }
  if (timingEndTime !== listRow.timingEndTime || !isValidShanghaiOffsetTime(timingEndTime)) {
    return uncertain('TIMING_MISMATCH');
  }
  const wall = timingEndTime.slice(0, 19);
  if (wall < beginTime || wall > original_end) return uncertain('TIMING_OUT_OF_RANGE');
  return {deadline_status: 'SCHEDULED_CLOSE_CONFIRMED', effective_end: wall, original_end, timing_end: wall};
}
