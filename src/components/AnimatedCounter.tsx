import React, { useEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';

interface AnimatedCounterProps {
  value: number;
  duration?: number;
  formatter?: (val: number) => string;
  prefix?: string;
  suffix?: string;
  className?: string;
}

export const AnimatedCounter: React.FC<AnimatedCounterProps> = ({
  value,
  duration = 650,
  formatter,
  prefix = '',
  suffix = '',
  className = '',
}) => {
  const [displayValue, setDisplayValue] = useState(value);
  const [pulseTick, setPulseTick] = useState(0);
  const prevValueRef = useRef(value);
  const startTimeRef = useRef<number | null>(null);
  const animFrameRef = useRef<number | null>(null);

  useEffect(() => {
    const startVal = prevValueRef.current;
    const endVal = value;

    if (startVal === endVal) {
      setDisplayValue(endVal);
      return;
    }

    setPulseTick((t) => t + 1);
    let cancel = false;
    startTimeRef.current = null;

    const easeOutExpo = (t: number): number => {
      return t === 1 ? 1 : 1 - Math.pow(2, -10 * t);
    };

    const step = (timestamp: number) => {
      if (cancel) return;
      if (!startTimeRef.current) startTimeRef.current = timestamp;
      const progress = Math.min((timestamp - startTimeRef.current) / duration, 1);
      const easedProgress = easeOutExpo(progress);

      const current = Math.round(startVal + (endVal - startVal) * easedProgress);
      setDisplayValue(current);

      if (progress < 1) {
        animFrameRef.current = requestAnimationFrame(step);
      } else {
        setDisplayValue(endVal);
        prevValueRef.current = endVal;
      }
    };

    animFrameRef.current = requestAnimationFrame(step);

    return () => {
      cancel = true;
      if (animFrameRef.current) {
        cancelAnimationFrame(animFrameRef.current);
      }
      prevValueRef.current = endVal;
    };
  }, [value, duration]);

  const formatted = formatter
    ? formatter(displayValue)
    : displayValue.toLocaleString('vi-VN');

  return (
    <motion.span
      key={pulseTick > 0 ? 'active' : 'init'}
      animate={pulseTick > 0 ? { scale: [1, 1.03, 1] } : undefined}
      transition={{ duration: 0.24, ease: [0.16, 1, 0.3, 1] }}
      className={`inline-block tabular-nums transition-colors duration-300 ${className}`}
    >
      {prefix}
      {formatted}
      {suffix}
    </motion.span>
  );
};
