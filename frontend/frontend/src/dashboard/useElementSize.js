import { useEffect, useRef, useState } from 'react';

export default function useElementSize(initialWidth = 900, initialHeight = 440) {
  const ref = useRef(null);
  const [size, setSize] = useState({ width: initialWidth, height: initialHeight });
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const update = () => {
      const { width, height } = element.getBoundingClientRect();
      if (width > 0 && height > 0) setSize(previous =>
        Math.abs(previous.width - width) < .1 && Math.abs(previous.height - height) < .1 ? previous : { width, height });
    };
    update();
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(update);
      observer.observe(element);
      return () => observer.disconnect();
    }
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);
  return [ref, size];
}
