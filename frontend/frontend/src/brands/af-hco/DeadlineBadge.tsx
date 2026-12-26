interface Props {
  end?: string;
  originalEnd?: string;
  timingEnd?: string;
  deadlineStatus?: string;
  unconfirmedIds?: readonly string[];
}

export default function DeadlineBadge({end, originalEnd, timingEnd, deadlineStatus, unconfirmedIds}: Props) {
  const confirmed = deadlineStatus === 'SCHEDULED_CLOSE_CONFIRMED' && originalEnd && timingEnd;
  return <span className="af-deadline">
    {confirmed ? <>
      原结束时间 <s>{originalEnd}</s> <strong>定时关闭生效时间（北京时间）{timingEnd}</strong>
      <small>原表档期与同期重叠均按新截止时间核对。</small>
    </> : <>结束时间（北京时间）{end || originalEnd || '未提供'}</>}
    {(deadlineStatus === 'UNCONFIRMED' || !!unconfirmedIds?.length) &&
      <strong className="af-warning">截止时间待核实 {unconfirmedIds?.join('、')}</strong>}
  </span>;
}
