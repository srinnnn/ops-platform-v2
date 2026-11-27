import React, { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import './LayoutTextFlip.css';

export default function LayoutTextFlip({ text, words, duration = 3200 }) {
  const [currentIndex, setCurrentIndex] = useState(0);
  const [reduceMotion, setReduceMotion] = useState(() =>
    typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  );

  useEffect(() => {
    const preference = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    if (!preference) return;
    const onChange = event => setReduceMotion(event.matches);
    preference.addEventListener?.('change', onChange);
    return () => preference.removeEventListener?.('change', onChange);
  }, []);

  useEffect(() => {
    if (reduceMotion || words.length < 2) return;
    const interval = window.setInterval(() => setCurrentIndex(index => (index + 1) % words.length), duration);
    return () => window.clearInterval(interval);
  }, [duration, reduceMotion, words.length]);

  const word = words[currentIndex] ?? words[0] ?? '';

  return <span className="layout-text-flip">
    <span className="layout-text-flip-lead">{text}</span>
    <motion.span layout={!reduceMotion} className="layout-text-flip-card" aria-hidden="true">
      <AnimatePresence mode="popLayout" initial={false}>
        <motion.span
          key={word}
          className="layout-text-flip-word"
          initial={reduceMotion ? false : { y: -28, filter: 'blur(8px)', opacity: 0 }}
          animate={{ y: 0, filter: 'blur(0px)', opacity: 1 }}
          exit={reduceMotion ? undefined : { y: 28, filter: 'blur(8px)', opacity: 0 }}
          transition={{ duration: reduceMotion ? 0 : 0.45, ease: 'easeOut' }}
        >{word}</motion.span>
      </AnimatePresence>
    </motion.span>
  </span>;
}
