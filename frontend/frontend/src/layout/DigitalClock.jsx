// Visual reference: Julien Thibeaut / Sliding Number Clock on 21st.dev.
// Independently implemented with the portal's existing Motion dependency.
import React, { useEffect, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import './DigitalClock.css';

const timeFormat = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit' });
const dateFormat = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short' });

function ClockNumber({ value, reduceMotion }) {
  return <span className="digital-clock-number">{value.split('').map((digit, index) => <span className="digital-clock-digit" key={index}><AnimatePresence initial={false}>
    <motion.span key={digit} initial={{ y: reduceMotion ? 0 : '40%', opacity: 0, filter: reduceMotion ? 'blur(0px)' : 'blur(4px)' }} animate={{ y: 0, opacity: 1, filter: 'blur(0px)' }} exit={{ y: reduceMotion ? 0 : '-35%', opacity: 0, filter: reduceMotion ? 'blur(0px)' : 'blur(4px)' }} transition={{ duration: reduceMotion ? 0 : .36, ease: [.22, 1, .36, 1] }}>{digit}</motion.span>
  </AnimatePresence></span>)}</span>;
}

export default function DigitalClock() {
  const [now, setNow] = useState(() => new Date());
  const reduceMotion = useReducedMotion();
  useEffect(() => {
    const update = () => setNow(new Date());
    const timer = window.setInterval(update, 1000);
    document.addEventListener('visibilitychange', update);
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', update); };
  }, []);
  const time = timeFormat.format(now);
  const date = Object.fromEntries(dateFormat.formatToParts(now).map(part => [part.type, part.value]));
  const day = `${date.year}.${date.month}.${date.day}`;
  return <time className="digital-clock" role="timer" aria-live="off" dateTime={now.toISOString()} aria-label={`当前时间 ${day} ${date.weekday} ${time}`} title={`${day} ${date.weekday}`}>
    <span className="digital-clock-digits" aria-hidden="true">{time.split(':').map((value, index) => <React.Fragment key={index}>{index > 0 && <span className="digital-clock-colon">:</span>}<ClockNumber value={value} reduceMotion={reduceMotion} /></React.Fragment>)}</span>
    <span className="digital-clock-date" aria-hidden="true"><span>{day}</span><span>{date.weekday}</span></span>
  </time>;
}
