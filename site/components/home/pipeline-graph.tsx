"use client";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { ArrowUpRight } from "lucide-react";
import { pipelineNodes, pipelineEdges, pipelineLabel, type Lane } from "@/lib/content/pipeline";
import { dictionary } from "@/lib/i18n/dictionaries";
import type { Locale } from "@/lib/i18n/config";
import { githubUrl } from "@/lib/routes";

type Track = { from: string; to: string; kind: string; d: string };
export function PipelineGraph({ locale }: { locale: Locale }) {
  const copy = dictionary(locale).pipeline;
  const id = useId().replaceAll(":", "");
  const graph = useRef<HTMLDivElement>(null);
  const [tracks, setTracks] = useState<Track[]>([]);
  const [selected, setSelected] = useState("surface");
  const [hover, setHover] = useState<string | null>(null);
  const active = hover ?? selected;
  const node = pipelineNodes.find((node) => node.id === active)!;
  const connected = new Set([
    active,
    ...pipelineEdges
      .filter((edge) => edge.from === active || edge.to === active)
      .flatMap((edge) => [edge.from, edge.to])
  ]);
  useLayoutEffect(() => {
    const root = graph.current!;
    const measure = () => {
      const origin = root.getBoundingClientRect();
      const measured = pipelineEdges.map((edge) => {
        const from = root.querySelector<HTMLElement>(`[data-node="${edge.from}"]`)!.getBoundingClientRect();
        const to = root.querySelector<HTMLElement>(`[data-node="${edge.to}"]`)!.getBoundingClientRect();
        const sameLane =
          pipelineNodes.find((n) => n.id === edge.from)!.lane ===
          pipelineNodes.find((n) => n.id === edge.to)!.lane;
        const x1 = from.left - origin.left + from.width / 2;
        const y1 = from.bottom - origin.top;
        const x2 = to.left - origin.left + to.width / 2;
        const y2 = to.top - origin.top;
        let d;
        if (sameLane && y2 > y1) d = `M${x1},${y1} C${x1},${y1 + 12} ${x2},${y2 - 12} ${x2},${y2}`;
        else {
          const leftward = to.left < from.left;
          const startX = (leftward ? from.left : from.right) - origin.left;
          const endX = (leftward ? to.right : to.left) - origin.left;
          const startY = from.top - origin.top + from.height / 2;
          const endY = to.top - origin.top + to.height / 2;
          const mid = (startX + endX) / 2 + (edge.kind === "resource" ? 9 : 0);
          d = `M${startX},${startY} C${mid},${startY} ${mid},${endY} ${endX},${endY}`;
        }
        return { ...edge, d };
      });
      setTracks(measured);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    measure();
    return () => observer.disconnect();
  }, []);
  const connections = (direction: "from" | "to") =>
    pipelineEdges
      .filter((e) => e[direction] === active)
      .map((e) =>
        pipelineLabel(
          pipelineNodes.find((n) => n.id === e[direction === "from" ? "to" : "from"])!,
          locale
        )
      )
      .join(" / ") || copy.empty;
  return (
    <div className="pipeline-shell">
      <div className="pipeline-toolbar mono">
        <span>FRAME / PRODUCT MAP</span>
        <div>
          <span className="line-key main" />
          {copy.main}
          <span className="line-key dependency" />
          {copy.dependency}
          <span className="line-key resource" />
          {copy.resource}
        </div>
      </div>
      <div className="pipeline-map" ref={graph}>
        <svg className="pipeline-tracks" aria-hidden="true">
          <defs>
            <marker id={id} markerWidth="5" markerHeight="5" refX="4" refY="2.5" orient="auto">
              <path d="M0 0L5 2.5L0 5" fill="none" stroke="currentColor" />
            </marker>
          </defs>
          {tracks.map((edge, index) => (
            <path
              key={index}
              d={edge.d}
              className={`track ${edge.kind} ${edge.from === active || edge.to === active ? "focused" : ""}`}
              markerEnd={`url(#${id})`}
            />
          ))}
        </svg>
        {(["content", "geometry", "surface", "temporal"] as Lane[]).map((lane, index) => (
          <section className={`pipeline-lane lane-${lane}`} key={lane}>
            <h3 className="mono">
              <span>{String(index + 1).padStart(2, "0")}</span>
              {copy.lanes[index]}
            </h3>
            <ol>
              {pipelineNodes
                .filter((node) => node.lane === lane)
                .map((node) => (
                  <li key={node.id} className={node.branch ? "branch-node" : ""}>
                    <button
                      type="button"
                      data-node={node.id}
                      aria-pressed={selected === node.id}
                      onClick={() => setSelected(node.id)}
                      onMouseEnter={() => setHover(node.id)}
                      onMouseLeave={() => setHover(null)}
                      className={`pipeline-node ${connected.has(node.id) ? "connected" : "unrelated"} ${active === node.id ? "selected" : ""}`}
                    >
                      <span className="node-pin" />
                      <span>{pipelineLabel(node, locale)}</span>
                      {node.id === "scgi" && (
                        <span className="research-dot" title={locale === "en" ? "Experimental" : "实验性"} />
                      )}
                    </button>
                  </li>
                ))}
            </ol>
          </section>
        ))}
      </div>
      <div className="pipeline-inspector" aria-live="polite">
        <div>
          <span className="mono">{pipelineLabel(node, locale)}</span>
          <p>{node.description[locale === "en" ? 0 : 1]}</p>
        </div>
        <dl>
          <div>
            <dt>{copy.consumes}</dt>
            <dd>{connections("to")}</dd>
          </div>
          <div>
            <dt>{copy.produces}</dt>
            <dd>{connections("from")}</dd>
          </div>
        </dl>
        <a href={`${githubUrl}/blob/master/${node.source}`} target="_blank" rel="noreferrer">
          {copy.source}
          <ArrowUpRight size={14} />
        </a>
      </div>
    </div>
  );
}
