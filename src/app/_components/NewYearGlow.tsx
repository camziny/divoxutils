"use client";

import React, { useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  DOT_LAUNCHES,
  GLOW_SECONDS,
  drawGlow,
  type Origin,
} from "../_lib/newYearGlow";
import styles from "./NewYearGlow.module.css";

export default function NewYearGlow({ year }: { year: number }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const leftDotRef = useRef<HTMLSpanElement>(null);
  const rightDotRef = useRef<HTMLSpanElement>(null);
  const lineRef = useRef<HTMLDivElement>(null);
  const [isPlaying, setIsPlaying] = useState(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    const leftDot = leftDotRef.current;
    const rightDot = rightDotRef.current;
    const line = lineRef.current;
    if (!canvas || !ctx || !leftDot || !rightDot || !line) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

    let frame = 0;
    let isCancelled = false;

    const start = () => {
      if (isCancelled) return;
      const bounds = canvas.getBoundingClientRect();
      const ratio = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = Math.round(bounds.width * ratio);
      canvas.height = Math.round(bounds.height * ratio);
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);

      const originOf = (element: HTMLElement): Origin => {
        const rect = element.getBoundingClientRect();
        return {
          x: rect.left + rect.width / 2 - bounds.left,
          y: rect.top + rect.height / 2 - bounds.top,
          radius: rect.height / 2,
        };
      };
      const origins = {
        leftDot: originOf(leftDot),
        rightDot: originOf(rightDot),
        line: originOf(line),
      };
      const yearLabel = { text: String(year), fontFamily: getComputedStyle(canvas).fontFamily };

      let startedAt: number | null = null;
      const render = (now: number) => {
        if (startedAt === null) {
          startedAt = now;
          setIsPlaying(true);
        }
        const elapsed = (now - startedAt) / 1000;
        drawGlow(ctx, bounds, origins, yearLabel, elapsed);
        if (elapsed < GLOW_SECONDS) frame = requestAnimationFrame(render);
      };
      frame = requestAnimationFrame(render);
    };

    document.fonts.ready.then(start);

    return () => {
      isCancelled = true;
      cancelAnimationFrame(frame);
    };
  }, [year]);

  const dotClassName = `${styles.dot} ${isPlaying ? styles.launched : ""}`;

  return (
    <div className="relative isolate">
      <canvas ref={canvasRef} aria-hidden="true" className={styles.sky} />
      <h1 className="text-4xl sm:text-5xl lg:text-6xl font-bold mb-4 tracking-tight">
        <Link
          href="/user/divox/characters"
          className="text-indigo-400 hover:text-indigo-300 transition-colors"
        >
          <span className="sr-only">divox</span>
          <span aria-hidden="true">
            d
            <span className="relative">
              ı
              <span
                ref={leftDotRef}
                className={dotClassName}
                style={{ animationDelay: `${DOT_LAUNCHES[0]}s` }}
              />
            </span>
            vox
          </span>
        </Link>
        <span className="text-white">
          <span className="sr-only">utils</span>
          <span aria-hidden="true">
            ut
            <span className="relative">
              ı
              <span
                ref={rightDotRef}
                className={dotClassName}
                style={{ animationDelay: `${DOT_LAUNCHES[1]}s` }}
              />
            </span>
            ls
          </span>
        </span>
      </h1>
      <div
        ref={lineRef}
        className={`w-24 h-1 bg-indigo-500 mx-auto rounded-full ${isPlaying ? styles.gathered : ""}`}
      />
      <span className="sr-only">Happy New Year {year}</span>
    </div>
  );
}
