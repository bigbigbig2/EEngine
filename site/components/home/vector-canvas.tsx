"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowUpRight, Maximize2, Minimize2, Minus, Move, Plus, RotateCcw } from "lucide-react";
import type { Locale } from "@/lib/i18n/config";

interface VectorCanvasProps {
  svgMarkup: string;
  href: string;
  title: string;
  badge?: string;
  locale: Locale;
  size?: "large" | "medium";
}

const MIN_SCALE = 0.6;
const MAX_SCALE = 3.5;
const STEP = 0.25;

function clamp(v: number, min: number, max: number) {
  return Math.min(max, Math.max(min, v));
}

export function VectorCanvas({
  svgMarkup,
  href,
  title,
  badge,
  locale,
  size = "large"
}: VectorCanvasProps) {
  const isZh = locale === "zh-CN";
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [mounted, setMounted] = useState(false);

  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const modalSurfaceRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  } | null>(null);
  const stateRef = useRef({ scale: 1, x: 0, y: 0 });
  stateRef.current = { scale, x: offset.x, y: offset.y };

  useEffect(() => {
    setMounted(true);
  }, []);

  const clampOffset = useCallback((x: number, y: number, nextScale: number, el: HTMLDivElement | null) => {
    const rect = el?.getBoundingClientRect();
    const limitX = rect ? Math.max(260, rect.width * nextScale * 0.72) : 900;
    const limitY = rect ? Math.max(220, rect.height * nextScale * 0.72) : 700;
    return {
      x: clamp(x, -limitX, limitX),
      y: clamp(y, -limitY, limitY)
    };
  }, []);

  const zoomTo = useCallback(
    (targetScale: number, anchor?: { clientX: number; clientY: number }, el?: HTMLDivElement | null) => {
      const prev = stateRef.current;
      const nextScale = clamp(Number(targetScale.toFixed(2)), MIN_SCALE, MAX_SCALE);
      if (nextScale === prev.scale) return;

      const activeEl = el ?? (fullscreen ? modalSurfaceRef.current : surfaceRef.current);
      const ratio = nextScale / prev.scale;
      let nextX = prev.x * ratio;
      let nextY = prev.y * ratio;

      if (anchor && activeEl) {
        const rect = activeEl.getBoundingClientRect();
        const px = anchor.clientX - (rect.left + rect.width / 2);
        const py = anchor.clientY - (rect.top + rect.height / 2);
        nextX = px - (px - prev.x) * ratio;
        nextY = py - (py - prev.y) * ratio;
      }

      const clamped = clampOffset(nextX, nextY, nextScale, activeEl);
      setScale(nextScale);
      setOffset(clamped);
    },
    [clampOffset, fullscreen]
  );

  const resetView = useCallback(() => {
    setScale(1);
    setOffset({ x: 0, y: 0 });
  }, []);

  const handleDoubleClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      const prev = stateRef.current;
      if (Math.abs(prev.scale - 1) > 0.04 || Math.hypot(prev.x, prev.y) > 8) {
        resetView();
      } else {
        zoomTo(1.75, { clientX: event.clientX, clientY: event.clientY }, event.currentTarget);
      }
    },
    [resetView, zoomTo]
  );

  const handlePointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: stateRef.current.x,
      originY: stateRef.current.y
    };
    setDragging(true);
  }, []);

  const handlePointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      const clamped = clampOffset(drag.originX + dx, drag.originY + dy, stateRef.current.scale, event.currentTarget);
      setOffset(clamped);
    },
    [clampOffset]
  );

  const handlePointerUp = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    dragRef.current = null;
    setDragging(false);
  }, []);

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        zoomTo(stateRef.current.scale + STEP);
      } else if (event.key === "-" || event.key === "_") {
        event.preventDefault();
        zoomTo(stateRef.current.scale - STEP);
      } else if (event.key === "0") {
        event.preventDefault();
        resetView();
      } else if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key)) {
        event.preventDefault();
        const step = 56;
        const dx = event.key === "ArrowLeft" ? step : event.key === "ArrowRight" ? -step : 0;
        const dy = event.key === "ArrowUp" ? step : event.key === "ArrowDown" ? -step : 0;
        setOffset((prev) => clampOffset(prev.x + dx, prev.y + dy, stateRef.current.scale, event.currentTarget));
      }
    },
    [clampOffset, resetView, zoomTo]
  );

  // Non-passive wheel zoom: inline requires Ctrl/Cmd (protects vertical page scroll); fullscreen zooms directly
  useEffect(() => {
    const el = fullscreen ? modalSurfaceRef.current : surfaceRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      if (!fullscreen && !event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const factor = event.deltaY < 0 ? 1.14 : 1 / 1.14;
      zoomTo(stateRef.current.scale * factor, { clientX: event.clientX, clientY: event.clientY }, el);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [fullscreen, zoomTo]);

  useEffect(() => {
    if (!fullscreen) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setFullscreen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", onKey);
    };
  }, [fullscreen]);

  const zoomPercent = Math.round(scale * 100);
  const isDefault = Math.abs(scale - 1) < 0.01 && Math.abs(offset.x) < 1 && Math.abs(offset.y) < 1;

  const labels = {
    zoomOut: isZh ? "缩小矢量画布" : "Zoom out vector canvas",
    zoomIn: isZh ? "放大矢量画布" : "Zoom in vector canvas",
    reset: isZh ? "重置视角" : "Reset view",
    expand: isZh ? "全屏画布" : "Fullscreen canvas",
    exitExpand: isZh ? "退出全屏" : "Exit fullscreen",
    rawSvg: isZh ? "原文件 SVG" : "Raw SVG",
    hintInline: isZh
      ? "拖拽画布平移 · Ctrl + 滚轮或按钮缩放 · 双击放大/复位"
      : "Drag to pan · Ctrl + Scroll or +/- to zoom · Double-click to toggle",
    hintFull: isZh
      ? "拖拽平移 · 直接滚轮缩放 · 双击放大/复位 · Esc 退出"
      : "Drag to pan · Scroll to zoom · Double-click to toggle · Esc to close"
  };

  const renderToolbar = (inModal: boolean) => (
    <div className="vc-toolbar">
      <div className="vc-meta mono">
        <span className="vc-dot" aria-hidden="true" />
        <span className="vc-title">{badge ?? title}</span>
      </div>
      <div className="vc-controls" role="group" aria-label={isZh ? "画布缩放控制" : "Canvas zoom controls"}>
        <button
          type="button"
          className="vc-btn"
          aria-label={labels.zoomOut}
          disabled={scale <= MIN_SCALE}
          onClick={() => zoomTo(scale - STEP)}
        >
          <Minus size={14} />
        </button>
        <span className="vc-zoom-readout mono" aria-live="polite">
          {zoomPercent}%
        </span>
        <button
          type="button"
          className="vc-btn"
          aria-label={labels.zoomIn}
          disabled={scale >= MAX_SCALE}
          onClick={() => zoomTo(scale + STEP)}
        >
          <Plus size={14} />
        </button>
        <button
          type="button"
          className="vc-btn"
          aria-label={labels.reset}
          disabled={isDefault}
          onClick={resetView}
        >
          <RotateCcw size={13} />
        </button>
        <span className="vc-sep" aria-hidden="true" />
        <button
          type="button"
          className="vc-btn vc-btn-label mono"
          aria-label={inModal ? labels.exitExpand : labels.expand}
          onClick={() => setFullscreen(!inModal)}
        >
          {inModal ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          <span>{inModal ? (isZh ? "退出" : "Close") : isZh ? "全屏" : "Expand"}</span>
        </button>
        <a
          className="vc-btn vc-btn-label mono"
          href={href}
          target="_blank"
          rel="noreferrer"
          aria-label={`${labels.rawSvg} (${title})`}
        >
          <span>SVG</span>
          <ArrowUpRight size={13} />
        </a>
      </div>
    </div>
  );

  const renderSurface = (inModal: boolean) => (
    <div
      ref={inModal ? modalSurfaceRef : surfaceRef}
      className={`vc-surface${dragging ? " is-dragging" : ""}${scale > 1.01 || inModal ? " is-pannable" : ""}`}
      tabIndex={0}
      role="region"
      aria-label={title}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      onDoubleClick={handleDoubleClick}
      onKeyDown={handleKeyDown}
    >
      <div
        className="vc-stage"
        style={{
          transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${scale})`
        }}
        dangerouslySetInnerHTML={{ __html: svgMarkup }}
      />
      <div className="vc-hint mono" aria-hidden="true">
        <Move size={11} />
        <span>{inModal ? labels.hintFull : labels.hintInline}</span>
      </div>
    </div>
  );

  return (
    <>
      <div className={`vector-canvas vc-${size}`}>
        {renderToolbar(false)}
        {fullscreen ? (
          <div className="vc-surface vc-placeholder" aria-hidden="true" />
        ) : (
          renderSurface(false)
        )}
      </div>

      {mounted &&
        fullscreen &&
        createPortal(
          <div
            className="vc-modal-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label={title}
            onClick={(event) => {
              if (event.target === event.currentTarget) setFullscreen(false);
            }}
          >
            <div className="vc-modal-frame">
              {renderToolbar(true)}
              {renderSurface(true)}
            </div>
          </div>,
          document.body
        )}
    </>
  );
}
