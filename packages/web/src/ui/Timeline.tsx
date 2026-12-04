/**
 * The session swimlane (web-ui.md §8): a hand-written SVG, no chart library (ADR-0033), following `Charts.tsx`
 * (theme token classes, `<title>`/`<desc>`, a visually hidden table with every number) and the graph page's pan and
 * zoom (`zoomBox`, `wheelFactor`, drag, arrow keys, + - 0, buttons), horizontal only here.
 *
 * Time runs left to right, one lane per agent (main agent on top, subagents by start, nested ones indented), the lane
 * labels are HTML in a column beside the plot so they never stretch. The drawing is in pixels of the plot at zoom 1;
 * zooming narrows the view box, and glyphs and text are counter-scaled so a marker stays round. Information is never
 * carried by colour alone: outcome is also fill (solid, hollow with a cross, hollow dashed), the kind of Spoor call
 * is the glyph, a background launch is a tick with a dot, waiting is hatched.
 */
import { Maximize2, Minus, Plus } from 'lucide-react'
import {
  type KeyboardEvent,
  type PointerEvent,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { LiveEventJson } from '../api/types'
import { type Bounds, wheelFactor, zoomBox } from '../lib/graphLayout'
import {
  formatMs,
  type Lane,
  modelLabel,
  type Outcome,
  SPOOR_CLASSES,
  type SpoorClass,
  type SpoorMark,
  type TimelineModel,
  type ToolSpan,
} from '../lib/liveTimeline'
import { IconButton } from './Button'
import { cx } from './cx'
import { connectorPath, formatTick, type Glyph, glyphPath, timeScale, timeTicks } from './timelineLayout'

export const AXIS_H = 26
export const LANE_H = 52
const TOOL_ROWS = 3
const ROW_H = 8
const ROW_GAP = 2
const TOOL_TOP = 6
const SPOOR_Y = 40
const GLYPH = 5
const COARSE_HEAD = 22
const COARSE_H = 24
const FALLBACK_W = 800

const GLYPHS: Record<SpoorClass, Glyph> = {
  search: 'circle',
  get: 'square',
  context: 'diamond',
  write: 'triangle-up',
  inject: 'triangle-down',
}
const CLASS_NAME: Record<SpoorClass, string> = {
  search: 'search',
  get: 'get',
  context: 'context',
  write: 'write',
  inject: 'injection',
}
const OUTCOME_TEXT: Record<Outcome, string> = { ok: 'ok', error: 'failed', interrupted: 'interrupted' }

const clock = (t: number) => new Date(t).toLocaleTimeString('en-GB')

/** The marker's own words: its tooltip, accessible name and table cell. */
export function markText(m: SpoorMark): string {
  const what = m.cls === 'inject' ? `injected ${m.op}` : `Spoor ${m.op}`
  const parts = [`${what} at ${clock(m.t)}`, OUTCOME_TEXT[m.outcome]]
  if (m.durationMs !== null) parts.push(formatMs(m.durationMs))
  if (m.cls === 'inject') {
    if (m.hits !== null) parts.push(`${m.hits} items`)
  } else if (m.enriched) {
    parts.push(`${m.hits} ${m.hits === 1 ? 'hit' : 'hits'}`)
    if (m.handles.length > 0) parts.push(m.handles.join(' '))
  } else parts.push('hits not matched to the request log')
  if (m.tokens !== null) parts.push(`~${m.tokens} tokens`)
  return parts.join(', ')
}

function toolText(t: ToolSpan): string {
  const parts = [t.target ? `${t.name} ${t.target}` : t.name, `at ${clock(t.start)}`]
  if (t.background) parts.push('launched in the background, its run is not timed')
  else if (t.running) parts.push('still running')
  else if (t.durationMs !== null) parts.push(formatMs(t.durationMs))
  if (t.outcome && t.outcome !== 'ok') parts.push(OUTCOME_TEXT[t.outcome])
  return parts.join(', ')
}

/** One marker glyph: solid = ok, hollow with a cross = failed, hollow dashed = interrupted. */
function Mark({ cls, outcome, size = GLYPH }: { cls: SpoorClass; outcome: Outcome; size?: number }) {
  const d = glyphPath(GLYPHS[cls], size)
  const tone =
    outcome === 'error'
      ? { stroke: 'stroke-danger', fill: 'fill-danger' }
      : outcome === 'interrupted'
        ? { stroke: 'stroke-warning', fill: 'fill-warning' }
        : { stroke: 'stroke-success', fill: 'fill-success' }
  return (
    <>
      <path
        d={d}
        className={cx(tone.stroke, outcome === 'ok' ? tone.fill : 'fill-bg')}
        strokeWidth={outcome === 'ok' ? 1 : 1.6}
        strokeDasharray={outcome === 'interrupted' ? '2 1.5' : undefined}
        vectorEffect="non-scaling-stroke"
      />
      {outcome === 'error' && (
        <path
          d={`M${-size * 0.6} ${-size * 0.6}L${size * 0.6} ${size * 0.6}M${size * 0.6} ${-size * 0.6}L${-size * 0.6} ${size * 0.6}`}
          className="stroke-danger"
          strokeWidth={1.4}
          vectorEffect="non-scaling-stroke"
        />
      )}
    </>
  )
}

/** The lane's label: `type · model` with the cards' degradation, and the "origin unknown" badge. */
function LaneLabel({ lane, sessionModel }: { lane: Lane; sessionModel: string | null }) {
  const m = modelLabel(lane.model, lane.modelSource, sessionModel)
  return (
    <div
      className="flex min-w-0 flex-col justify-center overflow-hidden pr-2 text-xs"
      style={{ height: LANE_H, paddingLeft: 8 + lane.depth * 10 }}
    >
      <span className="truncate font-medium" title={lane.type}>
        {lane.depth > 0 && <span aria-hidden="true">↳ </span>}
        {lane.type}
        {lane.running && <span className="sr-only"> (running)</span>}
      </span>
      <span className={cx('truncate', m.reported && !m.approx ? '' : 'text-muted')} title={m.text}>
        {m.approx && <span aria-hidden="true">≈ </span>}
        {m.text}
        {m.approx && <span className="sr-only"> (inherited from the session, approximate)</span>}
      </span>
      {lane.originUnknown && (
        <span
          className="mt-0.5 w-fit rounded border border-border-strong px-1 text-[10px] leading-4 text-muted"
          title="No Agent call could be matched to this subagent exactly or uniquely, so no connector is drawn."
        >
          origin unknown
        </span>
      )}
    </div>
  )
}

export function Timeline({
  model,
  events,
  sessionModel,
  title,
  description,
}: {
  model: TimelineModel
  events: readonly LiveEventJson[]
  sessionModel: string | null
  title: string
  description: string
}) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const wrapRef = useRef<HTMLDivElement>(null)
  const svgRef = useRef<SVGSVGElement>(null)
  const [plotW, setPlotW] = useState(FALLBACK_W)
  const [box, setBox] = useState<Bounds>({ x: 0, y: 0, width: FALLBACK_W, height: 1 })
  const boxRef = useRef(box)
  boxRef.current = box
  const drag = useRef<{ x: number; box: Bounds } | null>(null)
  const [active, setActive] = useState<string | null>(null)

  // the plot is as wide as its box; a new width starts fitted
  useEffect(() => {
    const el = wrapRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      const w = Math.floor(el.clientWidth)
      if (w > 0) setPlotW(w)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  useEffect(() => setBox({ x: 0, y: 0, width: plotW, height: 1 }), [plotW])

  const minW = plotW / 40
  const maxW = plotW
  const clampX = useCallback(
    (b: Bounds): Bounds => ({ ...b, x: Math.min(plotW - b.width, Math.max(0, b.x)) }),
    [plotW],
  )

  useEffect(() => {
    const svg = svgRef.current
    if (!svg) return
    // only ctrl/meta + wheel (a trackpad pinch sends ctrl) zooms: a plain wheel keeps scrolling the page
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      const ctm = svg.getScreenCTM?.()
      const b = boxRef.current
      const px = ctm ? new DOMPoint(e.clientX, e.clientY).matrixTransform(ctm.inverse()).x : b.x + b.width / 2
      setBox((c) => clampX(zoomBox(c, wheelFactor(e.deltaY, e.deltaMode), { x: px, y: 0 }, minW, maxW)))
    }
    svg.addEventListener('wheel', onWheel, { passive: false })
    return () => svg.removeEventListener('wheel', onWheel)
  }, [minW, maxW, clampX])

  const zoom = (f: number) => setBox((b) => clampX(zoomBox(b, f, { x: b.x + b.width / 2, y: 0 }, minW, maxW)))
  const fit = () => setBox({ x: 0, y: 0, width: plotW, height: 1 })
  const pan = (f: number) => setBox((b) => clampX({ ...b, x: b.x + b.width * f }))

  const onPointerDown = (e: PointerEvent<SVGSVGElement>) => {
    if (e.button !== 0 || (e.target as Element).closest('[data-marker]')) return
    drag.current = { x: e.clientX, box: boxRef.current }
    svgRef.current?.setPointerCapture?.(e.pointerId)
  }
  const onPointerMove = (e: PointerEvent<SVGSVGElement>) => {
    const d = drag.current
    if (!d) return
    const k = svgRef.current?.getScreenCTM?.()?.a || 1
    setBox(clampX({ ...d.box, x: d.box.x - (e.clientX - d.x) / k }))
  }
  const onPointerUp = () => {
    drag.current = null
  }
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return
    const keys: Record<string, () => void> = {
      ArrowLeft: () => pan(-0.1),
      ArrowRight: () => pan(0.1),
      '+': () => zoom(0.8),
      '=': () => zoom(0.8),
      '-': () => zoom(1.25),
      '0': fit,
    }
    const run = keys[e.key]
    if (run) {
      e.preventDefault()
      run()
    }
  }

  const scale = useMemo(() => timeScale(model.t0, model.t1, plotW), [model.t0, model.t1, plotW])
  const sx = box.width / plotW
  const { step, ticks } = useMemo(() => timeTicks(model.t0, model.t1), [model.t0, model.t1])
  const laneTop = (i: number) => AXIS_H + i * LANE_H
  const lanesBottom = AXIS_H + model.lanes.length * LANE_H
  const coarseTop = lanesBottom + (model.coarse.length > 0 ? COARSE_HEAD : 0)
  const H = coarseTop + model.coarse.length * COARSE_H + 4
  const yOf = new Map(model.lanes.map((l, i) => [l.key, laneTop(i)]))
  const toolY = (row: number) => TOOL_TOP + row * (ROW_H + ROW_GAP)
  const label = (key: string) => model.lanes.find((l) => l.key === key)
  const laneName = (agentId: string | null) => {
    const l = label(agentId ?? 'main')
    return l ? l.type : (agentId ?? 'main agent')
  }
  const marks = model.lanes.reduce((n, l) => n + l.spoor.length, 0)

  return (
    <figure className="min-w-0 rounded-md border border-border bg-bg" onKeyDown={onKeyDown}>
      <figcaption className="sr-only">
        {description} Arrow keys pan, plus and minus zoom, 0 fits the whole session. Tab moves between the
        Spoor markers.
      </figcaption>
      <div className="flex items-center justify-end gap-1 border-b border-border p-1">
        <span className="mr-auto pl-2 text-xs text-muted">Ctrl + wheel zooms, drag pans</span>
        <IconButton
          label="Zoom in"
          icon={<Plus className="size-4" aria-hidden="true" />}
          onClick={() => zoom(0.8)}
        />
        <IconButton
          label="Zoom out"
          icon={<Minus className="size-4" aria-hidden="true" />}
          onClick={() => zoom(1.25)}
        />
        <IconButton
          label="Fit to screen"
          icon={<Maximize2 className="size-4" aria-hidden="true" />}
          onClick={fit}
        />
      </div>
      <div className="flex">
        <div className="w-40 shrink-0 border-r border-border sm:w-52" style={{ paddingTop: AXIS_H }}>
          <ol aria-label="Agent lanes" className="m-0 list-none p-0">
            {model.lanes.map((l) => (
              <li key={l.key} className="border-b border-border" data-testid="lane-label">
                <LaneLabel lane={l} sessionModel={sessionModel} />
              </li>
            ))}
          </ol>
          {model.coarse.length > 0 && (
            <div
              className="px-2 pt-1 text-[11px] leading-tight text-muted"
              style={{ minHeight: COARSE_HEAD + model.coarse.length * COARSE_H }}
            >
              Background tasks, coarse
            </div>
          )}
        </div>
        <div ref={wrapRef} className="min-w-0 flex-1 overflow-hidden">
          <svg
            ref={svgRef}
            viewBox={`${box.x} 0 ${box.width} ${H}`}
            preserveAspectRatio="none"
            width="100%"
            height={H}
            className="block touch-pan-y select-none"
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
          >
            <title id={`${uid}-t`}>{title}</title>
            <desc id={`${uid}-d`}>{description}</desc>
            <defs>
              <pattern
                id={`${uid}-hatch`}
                width="6"
                height="6"
                patternUnits="userSpaceOnUse"
                patternTransform="rotate(45)"
              >
                <line x1="0" y1="0" x2="0" y2="6" className="stroke-muted" strokeWidth="2" />
              </pattern>
              <pattern id={`${uid}-dots`} width="5" height="5" patternUnits="userSpaceOnUse">
                <circle cx="1.5" cy="1.5" r="1" className="fill-muted" />
              </pattern>
            </defs>

            {/* biome-ignore lint/a11y/noAriaHiddenOnFocusable: plain drawing, no focusable child; the tables repeat it */}
            <g aria-hidden="true">
              {/* lane bands and the span of each agent's life */}
              {model.lanes.map((l, i) => (
                <g key={l.key}>
                  <rect
                    x={0}
                    y={laneTop(i)}
                    width={plotW}
                    height={LANE_H}
                    className={i % 2 ? 'fill-surface' : 'fill-bg'}
                  />
                  <line
                    x1={0}
                    x2={plotW}
                    y1={laneTop(i) + LANE_H}
                    y2={laneTop(i) + LANE_H}
                    className="stroke-border"
                    strokeWidth={1}
                    vectorEffect="non-scaling-stroke"
                  />
                  <rect
                    x={scale.x(l.start)}
                    y={laneTop(i) + TOOL_TOP - 2}
                    width={Math.max(1, scale.x(l.end) - scale.x(l.start))}
                    height={ROW_H * TOOL_ROWS + ROW_GAP * (TOOL_ROWS - 1) + 4}
                    className="fill-surface-2"
                  />
                </g>
              ))}
              {/* axis */}
              <line
                x1={0}
                x2={plotW}
                y1={AXIS_H}
                y2={AXIS_H}
                className="stroke-border-strong"
                strokeWidth={1}
                vectorEffect="non-scaling-stroke"
              />
              {ticks.map((t) => (
                <g key={t} transform={`translate(${scale.x(t)} 0) scale(${sx} 1)`}>
                  <line
                    y1={AXIS_H - 4}
                    y2={AXIS_H}
                    className="stroke-border-strong"
                    strokeWidth={1}
                    vectorEffect="non-scaling-stroke"
                  />
                  <text y={AXIS_H - 8} textAnchor="middle" className="fill-muted" style={{ fontSize: 10 }}>
                    {formatTick(t, step)}
                  </text>
                </g>
              ))}
              {/* waiting: hatched */}
              {model.lanes.map((l) =>
                l.waits.map((w) => (
                  <rect
                    key={`${l.key}-w${w.start}`}
                    data-testid="wait"
                    x={scale.x(w.start)}
                    y={(yOf.get(l.key) ?? 0) + TOOL_TOP - 2}
                    width={Math.max(2, scale.x(w.end) - scale.x(w.start))}
                    height={LANE_H - TOOL_TOP}
                    fill={`url(#${uid}-hatch)`}
                    className="stroke-border-strong"
                    strokeWidth={1}
                    vectorEffect="non-scaling-stroke"
                  >
                    <title>{`${l.type} waiting for input from ${clock(w.start)}`}</title>
                  </rect>
                )),
              )}
              {/* turn separators: a marker only, never the prompt */}
              {model.turns.map((t) => (
                <g key={t.n} data-testid="turn" transform={`translate(${scale.x(t.t)} 0)`}>
                  <line
                    y1={AXIS_H}
                    y2={lanesBottom}
                    className="stroke-border-strong"
                    strokeWidth={1}
                    strokeDasharray="4 3"
                    vectorEffect="non-scaling-stroke"
                  />
                  <g transform={`scale(${sx} 1)`}>
                    <text x={3} y={AXIS_H + 10} className="fill-muted" style={{ fontSize: 9 }}>
                      {`turn ${t.n}`}
                    </text>
                  </g>
                </g>
              ))}
              {/* spawn connectors */}
              {model.connectors.map((c) => {
                const y1 = (yOf.get(c.fromKey) ?? AXIS_H) + TOOL_TOP + ROW_H / 2
                const y2 = (yOf.get(c.toKey) ?? AXIS_H) + TOOL_TOP + ROW_H / 2
                return (
                  <g key={`${c.fromKey}-${c.toKey}`} data-testid="connector" data-link={c.how}>
                    <path
                      d={connectorPath(scale.x(c.fromT), y1, scale.x(c.toT), y2)}
                      fill="none"
                      className="stroke-accent"
                      strokeWidth={1.5}
                      strokeDasharray={c.how === 'unique' ? '5 3' : undefined}
                      vectorEffect="non-scaling-stroke"
                    >
                      <title>{`spawned by ${laneName(c.fromKey === 'main' ? null : c.fromKey)} (${c.how === 'exact' ? 'exact link' : 'the only candidate'})`}</title>
                    </path>
                  </g>
                )
              })}
              {/* tool calls */}
              {model.lanes.map((l) =>
                l.tools.map((t) => {
                  const y = (yOf.get(l.key) ?? 0) + toolY(t.row)
                  const bad = t.outcome === 'error' || t.outcome === 'interrupted'
                  return t.kind === 'bar' ? (
                    <rect
                      key={t.key}
                      data-testid="tool-bar"
                      x={scale.x(t.start)}
                      y={y}
                      width={Math.max(2, scale.x(t.end) - scale.x(t.start))}
                      height={ROW_H}
                      className={cx(
                        bad ? 'fill-danger' : 'fill-accent',
                        t.running ? 'opacity-50 motion-safe:animate-pulse stroke-accent' : 'opacity-80',
                      )}
                      strokeDasharray={t.running ? '4 2' : undefined}
                      vectorEffect="non-scaling-stroke"
                    >
                      <title>{toolText(t)}</title>
                    </rect>
                  ) : (
                    <g key={t.key} data-testid="tool-tick" transform={`translate(${scale.x(t.start)} ${y})`}>
                      <line
                        y1={0}
                        y2={ROW_H}
                        className="stroke-fg"
                        strokeWidth={1.5}
                        vectorEffect="non-scaling-stroke"
                      />
                      {t.background && (
                        <g transform={`scale(${sx} 1)`}>
                          <circle cy={-1} r={2.2} className="fill-fg" />
                        </g>
                      )}
                      <title>{toolText(t)}</title>
                    </g>
                  )
                }),
              )}
              {/* now */}
              {model.live && (
                <line
                  x1={scale.x(model.t1)}
                  x2={scale.x(model.t1)}
                  y1={AXIS_H}
                  y2={lanesBottom}
                  className="stroke-accent"
                  strokeWidth={1}
                  strokeDasharray="2 2"
                  vectorEffect="non-scaling-stroke"
                />
              )}
              {/* coarse lanes: dashed outline, dotted fill, no exact times */}
              {model.coarse.map((c, i) => (
                <g key={c.key} data-testid="coarse-lane">
                  <rect
                    x={scale.x(c.start)}
                    y={coarseTop + i * COARSE_H + 3}
                    width={Math.max(6, scale.x(c.end) - scale.x(c.start))}
                    height={COARSE_H - 8}
                    fill={`url(#${uid}-dots)`}
                    className="stroke-muted"
                    strokeWidth={1}
                    strokeDasharray="4 3"
                    vectorEffect="non-scaling-stroke"
                  />
                  <g
                    transform={`translate(${scale.x(c.start) + 4} ${coarseTop + i * COARSE_H + 15}) scale(${sx} 1)`}
                  >
                    <text className="fill-fg" style={{ fontSize: 10 }}>
                      {`${c.type}${c.name ? ` ${c.name}` : ''} · ${c.status}`}
                    </text>
                  </g>
                </g>
              ))}
            </g>

            {/* Spoor track: focusable, one glyph per class */}
            {model.lanes.map((l) =>
              l.spoor.map((m) => {
                const id = `${uid}-m${m.id}`
                const y = (yOf.get(l.key) ?? 0) + SPOOR_Y
                return (
                  // biome-ignore lint/a11y/noInteractiveElementToNoninteractiveRole: a focusable image marker, its text is the tooltip
                  <g
                    key={m.id}
                    data-marker=""
                    data-testid="spoor-marker"
                    data-class={m.cls}
                    data-outcome={m.outcome}
                    role="img"
                    tabIndex={0}
                    aria-label={`${laneName(l.agentId)}: ${markText(m)}`}
                    transform={`translate(${scale.x(m.t)} ${y}) scale(${sx} 1)`}
                    className="cursor-pointer focus:outline-none [&:focus-visible>.ring]:stroke-[var(--c-focus)]"
                    onFocus={() => setActive(id)}
                    onBlur={() => setActive((a) => (a === id ? null : a))}
                    onMouseEnter={() => setActive(id)}
                    onMouseLeave={() => setActive((a) => (a === id ? null : a))}
                  >
                    <circle
                      className="ring"
                      r={GLYPH + 4}
                      fill="transparent"
                      stroke="transparent"
                      strokeWidth={2}
                    />
                    <Mark cls={m.cls} outcome={m.outcome} />
                    <title>{markText(m)}</title>
                  </g>
                )
              }),
            )}
          </svg>
          <p className="min-h-5 px-2 py-1 text-xs text-muted" data-testid="marker-detail">
            {(() => {
              for (const l of model.lanes) {
                const m = l.spoor.find((s) => `${uid}-m${s.id}` === active)
                if (m) return `${laneName(l.agentId)}: ${markText(m)}`
              }
              return marks > 0
                ? 'Hover or focus a marker for its details.'
                : 'No Spoor call in this session yet.'
            })()}
          </p>
        </div>
      </div>
      <Legend />
      <EventTable events={events} laneName={laneName} title={title} />
    </figure>
  )
}

/** What the symbols and cues mean; every entry is a glyph and a word. */
function Legend() {
  const outcomes: Outcome[] = ['ok', 'error', 'interrupted']
  return (
    <div
      className="flex flex-wrap gap-x-5 gap-y-1 border-t border-border px-3 py-2 text-xs text-muted"
      data-testid="timeline-legend"
    >
      {SPOOR_CLASSES.map((c) => (
        <span key={c} className="inline-flex items-center gap-1">
          <svg width="14" height="14" viewBox="-7 -7 14 14" aria-hidden="true">
            <Mark cls={c} outcome="ok" size={4.5} />
          </svg>
          {CLASS_NAME[c]}
        </span>
      ))}
      <span aria-hidden="true">|</span>
      {outcomes.map((o) => (
        <span key={o} className="inline-flex items-center gap-1">
          <svg width="14" height="14" viewBox="-7 -7 14 14" aria-hidden="true">
            <Mark cls="search" outcome={o} size={4.5} />
          </svg>
          {OUTCOME_TEXT[o]}
          {o === 'error' ? ' (hollow, crossed)' : o === 'interrupted' ? ' (hollow, dashed)' : ' (solid)'}
        </span>
      ))}
      <span aria-hidden="true">|</span>
      <span className="inline-flex items-center gap-1">
        <svg width="22" height="12" viewBox="0 0 22 12" aria-hidden="true">
          <rect x="1" y="2" width="20" height="8" className="fill-accent opacity-80" />
        </svg>
        tool call with its duration
      </span>
      <span className="inline-flex items-center gap-1">
        <svg width="10" height="12" viewBox="0 0 10 12" aria-hidden="true">
          <line x1="5" y1="2" x2="5" y2="11" className="stroke-fg" strokeWidth="1.5" />
          <circle cx="5" cy="2" r="2" className="fill-fg" />
        </svg>
        tick: no duration known, or a background launch
      </span>
    </div>
  )
}

/** Every event as a table for screen readers, in time order. */
function EventTable({
  events,
  laneName,
  title,
}: {
  events: readonly LiveEventJson[]
  laneName: (agentId: string | null) => string
  title: string
}) {
  return (
    <table className="sr-only" data-testid="events-table">
      <caption>{`${title}: events in time order`}</caption>
      <thead>
        <tr>
          <th scope="col">Time</th>
          <th scope="col">Agent</th>
          <th scope="col">Event</th>
          <th scope="col">Detail</th>
          <th scope="col">Duration</th>
          <th scope="col">Outcome</th>
          <th scope="col">Hits and handles</th>
        </tr>
      </thead>
      <tbody>
        {events.map((e) => (
          <tr key={e.id}>
            <td>{clock(Date.parse(e.ts))}</td>
            <td>{laneName(e.agent_id)}</td>
            <td>{e.kind === 'prompt' ? 'turn started' : e.kind}</td>
            <td>{[e.name, e.target].filter(Boolean).join(' ')}</td>
            <td>{e.duration_ms === null ? '' : formatMs(e.duration_ms)}</td>
            <td>{e.outcome ?? ''}</td>
            <td>
              {typeof e.data.hits === 'number' ? `${e.data.hits}` : ''}
              {Array.isArray(e.data.handles) && e.data.handles.length > 0
                ? ` ${e.data.handles.join(' ')}`
                : ''}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}
