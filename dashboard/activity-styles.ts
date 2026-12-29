import { modelPanelStyles } from "./activity-model-panel-styles";

export const activityStyles = `
${modelPanelStyles}
.editor {
  --edge: #524e67; --panel: #1c1c2a; --border: #39394b; --muted: #adaec4;
  --accent: #b8a7ff; --ink: #f4f3fc; --line: 1px; --radius: 13px;
  --outline:var(--edge); --running-edge:#287767; --waiting-edge:#9e4d5a;
  --running-highlight:#69e7c5; --waiting-highlight:#ffadb6;
  position:relative; color-scheme:dark; color: var(--ink); background:#101019; margin: 0 auto;
  font: 14px/1.4 Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
  border-radius: 16px; border: 1px solid #333346; overflow: hidden; container-type: inline-size;
  -webkit-font-smoothing: antialiased;
}
.editor, .editor * { box-sizing: border-box }
button { font: inherit; color: inherit; border: 0; appearance: none; background: none; padding: 0; cursor: pointer; touch-action: manipulation; -webkit-tap-highlight-color:transparent }
button:focus-visible { outline: 2px solid #c3b4ff; outline-offset: 3px }
.toolbar, .segmented, .key-toggle, .settings, .option { display: flex; align-items: center }
.toolbar { justify-content: space-between; padding: 12px 16px; gap: 8px; background: linear-gradient(110deg,#191923,#161621); border-bottom: 1px solid #303042 }
.segmented { gap: 3px; padding: 3px; background: #0f0f18; border: 1px solid #2f2e40; border-radius: 11px }
.toolbar button, .settings button { border-radius: 8px; line-height: 1; font-size: 12.5px; font-weight: 550; color:#aaa9bf; transition: background .14s,color .14s }
.toolbar button:hover, .settings button:hover { color: #fff; background: #282737 }
.segmented [aria-pressed=true] { color:#f4f0ff; background:linear-gradient(110deg,#393053,#322c49); box-shadow: inset 0 0 0 1px #594a7f, 0 1px 4px #0003 }
.key-toggle { gap:5px; padding:9px 10px }
.key-toggle[aria-expanded=true] { color:var(--accent); background:#322b48 }
.key-toggle[aria-expanded=true] svg { transform:rotate(180deg) }
.diagram-heading { position:relative; flex:none }
.diagram-heading #key {
  position:absolute; z-index:5; inset:100% 0 auto; max-height:min(380px,45dvh,var(--key-room,100dvh)); overflow:auto;
  overscroll-behavior:contain; box-shadow:0 8px 18px #0003
}
#key:not([hidden]) { display:grid; grid-template-columns:1fr 1fr; gap:15px 24px; background:#191925; padding:19px 24px 16px; border-bottom:1px solid #373548 }
.key-item { display:flex; gap:11px; align-items:flex-start }
.key-item .glyph { font-size:18px }
.key-item strong { display:block; font-size:13px; font-weight:600; margin-bottom:2px }
.key-item span, #key p { color:var(--muted); font-size:12px }
#key p { margin:0; padding-top:12px; border-top:1px solid #343345; grid-column:1/-1 }
#hint { position:absolute; z-index:4; width:max-content; max-width:min(240px,calc(100cqw - 24px)); padding:10px 13px; border-radius:10px; border:1px solid #56516b; background:#292738; box-shadow:0 5px 20px #0005; pointer-events:none; font-size:12px; line-height:1.45 }
#hint strong { font-weight:600 }
#hint span { display:block; color:#c1bfd4; margin-top:2px }
#hint::after { content:""; width:9px; height:9px; position:absolute; left:var(--pointer); bottom:-6px; transform:translateX(-50%) rotate(45deg); border:1px solid #56516b; border-width:0 1px 1px 0; background:inherit }
#hint.pinned { pointer-events:auto }
#hint[data-side=below]::after { bottom:auto; top:-6px; transform:translateX(-50%) rotate(225deg) }
#hint[data-side=left]::after { left:auto; right:-6px; bottom:auto; top:var(--pointer); transform:translateY(-50%) rotate(-45deg) }
#hint[data-side=right]::after { left:-6px; bottom:auto; top:var(--pointer); transform:translateY(-50%) rotate(135deg) }
#hint:has(.subscription-usage) { display:flex; flex-direction:column; width:320px; padding:12px 14px; font-variant-numeric:tabular-nums }
#hint:has(.subscription-usage) > strong { font-size:14px }
.subscription-usage { --track:#414961; --fill:#55a7ff; margin-top:8px; overflow:auto; overscroll-behavior:contain; touch-action:pan-y }
.light .subscription-usage { --track:#dce4f0; --fill:#186ccc }
.usage-plan { font-size:13px; font-weight:600 }
.usage-model,.usage-note,.usage-now,.usage-reset { color:var(--muted) }
.usage-note,.usage-window:first-child { margin-top:10px }
.usage-line { display:grid; grid-template-columns:minmax(0,1fr) 7.5ch; align-items:center; gap:2px 10px; margin-block:3px }
.usage-track { height:8px; position:relative; background:var(--track); border-radius:4px }
.usage-track[role=img] { background:repeating-linear-gradient(120deg,var(--track) 0 4px,var(--border) 4px 7px) }
.usage-fill { height:100%; border-radius:inherit; background:var(--fill) }
.usage-tick {
  position:absolute; top:-4px; bottom:-4px; left:var(--elapsed); transform:translateX(-50%);
  width:2px; border-radius:2px; background:var(--ink); box-shadow:0 0 0 1px var(--panel)
}
.usage-percent { text-align:right; white-space:nowrap }
.usage-now {
  grid-column:1; position:relative; font-size:11px; text-align:center;
  width:min(100%,11em); left:clamp(0px,calc(var(--elapsed) - 5.5em),calc(100% - 11em))
}
.usage-reset { font-size:11px }
.canvas {
  --dot: #49465966;
  background:
    radial-gradient(ellipse at 5% 0%, #472c872b, transparent 58%),
    radial-gradient(ellipse at 95% 100%, #42357b22, transparent 55%), #101019;
  padding: 14px 0 21px;
}
.start { width:15px; height:15px; background:#f0ebff; border-radius:50%; border:var(--line) solid var(--outline) }
.triggers, .badges { display:flex; gap:4px; position:absolute; align-items:flex-start }
.triggers { right:calc(50% + 11px); bottom:calc(50% + 5px) }
.glyph { display:grid; place-items:center; color:var(--accent); width:1em; height:1em; flex-shrink:0 }
.badge { display:grid; place-items:center; position:relative; width:31px; height:31px; font-size:17px; border-radius:10px; border:var(--line) solid var(--outline); background:linear-gradient(130deg,#383050,#2c2743); box-shadow:0 3px 7px #09051238 }
.badge::before { content:""; position:absolute; inset:-2px }
.trigger { width:25px; height:25px; font-size:15px; border-radius:8px; background:linear-gradient(130deg,#322b48,#252237) }
/* Half of each 32px control sits outside the box, whose outline is 1px outside the padding edge. */
.badges { left:-17px; top:-17px; z-index:1; flex-direction:column; align-items:center }
.badges .kind { width:32px; height:32px; border-radius:9px }
.badges:has(.model-stack) { align-items:flex-start; max-width:calc(50% + 10px); pointer-events:none }
.badges:has(.model-stack) button { pointer-events:auto }
.model-group-label { max-width:100% }
.model-stack { display:flex; flex-direction:column; align-items:center; width:32px; padding-block:2px; isolation:isolate }
.model { width:20px; height:20px; border-radius:50%; font-size:13px; background:#202031; z-index:var(--priority) }
.model::before { border-radius:inherit; inset:0 }
.model + .model { margin-top:-5px }
.model[data-active=true] { width:26px; height:26px; font-size:17px; z-index:1 }
.model .glyph { color:#e6deff }
.model [data-symbol=anthropic] { color:#fc966b }
.model :is([data-symbol=anthropic],[data-symbol=typesafe]) { font-size:1.2em }
.model[data-active=true]::after {
  content:""; position:absolute; top:-1px; right:-2px; width:8px; height:8px;
  border-radius:50%; background:var(--running-highlight); box-shadow:0 0 0 1.5px var(--panel); pointer-events:none
}
.model:focus-visible { outline-color:var(--accent); outline-offset:0 }
.model[aria-describedby] { z-index:2 }
.badge:not(.model):is(:hover,:focus-visible), .comment:is(:hover,:focus-visible), .badge[aria-describedby] {
  --outline:var(--accent); background:#3b3454
}
.kind:is(:hover,:focus-visible,[aria-describedby]) { --outline:#d0bbff; background:#483b67 }
.copy {
  width:100%; text-align:left; padding:15px 14px 11px 25px; border-radius:var(--radius);
  display:grid; align-content:center; gap:3px; min-width:0; overflow-wrap:anywhere
}
.name { font-size:14px; font-weight:620; letter-spacing:-.012em }
.description { color:var(--muted); font-size:12.5px; line-height:1.4 }

.settings { justify-content:space-between; padding:8px 18px 11px; gap:8px; border-bottom:1px solid #313045; background:#171621 }
.setting > span { display:block; font-size:11.5px; color:#c6c4d6; margin:0 0 5px 3px; font-weight:500 }
.settings button { white-space:nowrap; font-size:12px; padding:0 11px; height:30px }
#hint ul { list-style:none; padding:0; margin:0 }
#hint li+li { margin-top:8px; border-top:1px solid #4e4a63; padding-top:8px }
.step-count, .count, .model-group-label { font-variant-numeric:tabular-nums; font-size:11px; border-radius:7px; border:var(--line) solid var(--outline); padding:4px 8px }
.step-count, .count, .model-group-label { line-height:1; font-weight:550 }
.step-count, .model-group-label { overflow-wrap:anywhere; color:#c2bfd6; background:#232230 }
.step-count { position:absolute; right:var(--badge-right); top:-11px; max-width:calc(50% - 12px - var(--badge-right)); z-index:1 }
.step-count.finished { display:grid; min-width:min-content; gap:2px; text-align:center; line-height:1.25 }
.step-count.finished > :is(.visits,.measurement) { white-space:nowrap }
.running:enabled:not(.zero) { color:#95ebce; background:#113632; border-color:var(--running-edge) }
.count { position:relative; display:flex; align-items:center; gap:7px; color:#d0cde4; background:#201f30; padding:4px 8px; z-index:1 }
.count::before, .running::before { content:""; position:absolute; inset:-4px }
.movement { color:#bfbcd2; background:#191827 }
.guard { color:#d3bfff; font-weight:650 }
.end { width:23px; height:23px; border-radius:50%; border:var(--line) solid var(--outline); display:grid; place-items:center }
.end::after { content:""; width:11px; height:11px; border-radius:50%; background:#e9e7f8 }
.merge-icon { --routing-fill:#242136; width:max-content; flex-shrink:0 }
.merge-icon > svg { display:block; overflow:visible; fill:var(--routing-fill); stroke:var(--outline); stroke-width:var(--line) }
.key-item .merge-icon svg { width:20px; height:15px; margin-top:2px }
.question { margin:0 14px 8px; font-size:11.5px; color:var(--muted); text-wrap:balance; overflow-wrap:anywhere }
.question:focus-visible { outline:2px solid var(--accent); outline-offset:3px }
.placed:has(> .activity) { --exit-depth:calc(var(--outcome-half) + 8px); padding-bottom:var(--exit-depth) }
.outcomes {
  position:relative; display:flex; align-self:flex-end; width:max-content; gap:9px;
  margin:4px 10px calc(-1 * var(--outcome-half) - 1px) 0
}
.outcome {
  --outcome-fill:#232133; position:relative; min-width:36px; max-width:130px; padding:3px 7px;
  border:var(--line) solid var(--outlet,var(--edge)); border-radius:6px;
  font-size:10.5px; line-height:1.3; font-weight:600; color:#d3bfff;
  text-align:center; overflow-wrap:anywhere; background:var(--outcome-fill)
}
.outcome::before {
  content:""; position:absolute; inset:calc(-1 * var(--line)); border-radius:inherit; pointer-events:none;
  border:var(--line) solid var(--outline,var(--edge)); clip-path:inset(0 0 50% 0)
}
.outcome > svg {
  position:absolute; left:calc(50% - 8px); top:100%; overflow:visible; fill:var(--outcome-fill);
  stroke:var(--outlet,var(--edge)); stroke-width:var(--line); stroke-linejoin:round
}
.key-item .outcome { flex-shrink:0; min-width:0; padding:2px 4px }
.glyph img { width:100%; height:100%; border-radius:50% }
[data-symbol=typesafe] { font-size:19px }
.context { display:flex; align-items:center; justify-content:space-between; gap:9px; padding:10px 18px; background:#171621; border-bottom:1px solid #313045 }
.context button { font-size:11px; line-height:1; padding:6px 9px; white-space:nowrap; color:var(--muted); border-radius:6px }
.context button:hover { color:white }
.context .segmented { flex-shrink:0 }
#units { color:var(--muted); font-size:11.5px }
.activity { flex-direction:column; border:1px solid transparent; border-radius:var(--radius); isolation:isolate }
.task-outline {
  position:absolute; top:-1px; left:-1px; width:calc(100% + 2px); height:calc(100% + 2px);
  overflow:visible; pointer-events:none; z-index:-1; fill:#1e1e2e;
  stroke:var(--outline); stroke-width:var(--line); stroke-linejoin:round
}
.copy { background:none; border:none; box-shadow:none; padding-bottom:6px; flex:1 }
.activity:has(.copy:hover) > .task-outline { fill:#272539 }
.activity:has(.copy[aria-pressed=true]) > .task-outline { fill:#29243c; stroke:var(--accent) }
.effects { min-width:0; margin:0 14px 8px 25px }
.effect { display:flex; align-items:center; gap:4px; font-size:11.5px; color:#ccbbff; min-height:23px; border-radius:4px; text-align:left; max-width:100%; overflow-wrap:anywhere }
.effect:hover, .effect[aria-describedby] { color:#fff; background:#493d6a }
.effect .glyph { font-size:14px }
.target { color:#e4dcff; font-weight:540 }
.measurement { color:#c4e2ff; font-variant-numeric:tabular-nums; font-weight:570; margin-left:auto; white-space:nowrap }
.missing { color:#aaa8bf; font-weight:400; font-size:11px }
.count::before { content:none }
.count[data-edge] { display:grid; grid-template-columns:minmax(0,1fr); padding:4px 8px; row-gap:3px; font-size:10.5px }
.count[data-edge] .wait { border:0; padding:0 }
.count[data-edge] :is(.queued,.queue-count) {
  grid-row:1; position:relative; justify-self:end; margin:-15px -14px 0 0; font-size:10px; font-weight:550;
  padding:3px 7px; border:var(--line) solid var(--outline); border-radius:7px; color:var(--muted); background:var(--panel)
}
.count[data-edge] .queued:not(.zero,[disabled]) { color:#ffadb5; background:#451f2b; border-color:var(--waiting-edge) }
.queued::after { content:""; position:absolute; inset:-7px -5px }
.queued:hover { text-decoration:underline }
.zero { color:#bbb8cc }
.wait { color:#b3cde9; padding-left:7px; border-left:1px solid #514d66; font-weight:450 }
#definition { background:#171621; border-top:1px solid #313045 }
#definition summary { padding:12px 18px; cursor:pointer; color:#c8bfdc; font-size:12px }
#definition pre { margin:0; padding:12px 18px; background:#111019; overflow:auto; max-height:380px; font:12px/1.6 ui-monospace, monospace; color:#d6cef0 }
#tasks { width:min(400px,calc(100% - 28px)); max-height:min(85%,440px); background:#1d1c2b; border:1px solid #504c66; color:var(--ink); padding:0; border-radius:16px; box-shadow:0 20px 70px #06041088 }
#tasks::backdrop { background:#070611ae; backdrop-filter:blur(3px) }
#tasks header, #tasks li { display:flex; align-items:center; justify-content:space-between; gap:12px }
#tasks header { padding:16px 17px; background:#262436; border-bottom:1px solid #413c55 }
#tasks h2 { font-size:17px; margin:3px 0 0; font-weight:620 }
#tasks header button { font-size:22px; color:#cdc4e9; width:30px; height:30px; line-height:1; border-radius:9px; background:#39364b; flex-shrink:0 }
#tasks header button:hover { background:#544d72 }
#tasks ul { margin:0; list-style:none; padding:0 17px }
#tasks li { padding:13px 0 }
#tasks li+li { border-top:1px solid #363447 }
#tasks strong { font-size:13px; font-weight:570 }
.task-path,.task-id,.age,.empty { color:#bfbad4; font-size:12px }
.task-id { display:block; font:11px/1.5 ui-monospace, monospace; margin-top:2px }
.age { font-size:11.5px; white-space:nowrap; font-variant-numeric:tabular-nums }
.empty { padding:24px 15px; text-align:center; margin:0 }

:host { display:block; min-width:0; color-scheme:light dark }
[hidden] { display:none !important }
.editor { --radius-x:72px; --radius-y:33px; overflow-wrap:anywhere }
.toolbar strong { font-size:14px }
.canvas { overflow:clip; overflow-anchor:none; min-height:100px; max-height:75svh; position:relative; touch-action:none; cursor:grab; user-select:none; -webkit-user-select:none }
.canvas::before {
  content:""; position:absolute; left:0; top:0; pointer-events:none;
  width:calc(100% / var(--grid-scale) + var(--tile)); height:calc(100% / var(--grid-scale) + var(--tile));
  background:radial-gradient(circle,var(--dot) calc(.8px / var(--grid-scale)),transparent calc(1px / var(--grid-scale))) 0 0 / var(--tile) var(--tile);
  transform-origin:top left; transform:var(--grid-position) scale(var(--grid-scale));
}
.canvas.dragging, .canvas.dragging * { cursor:grabbing }
.stage { width:max-content; transform-origin:top left }
.flow { position:relative }
.viewport-controls { display:flex; flex-wrap:wrap; gap:6px; margin-left:auto; max-width:100% }
.viewport-controls button:focus-visible { outline-color:var(--accent) }
.next-start::before, .next-end::before { content:""; width:15px; height:15px; background:currentColor; border-radius:50% }
.next-end::before { width:11px; height:11px; outline:1.5px solid currentColor; outline-offset:4px }
.light :is(.next-start,.next-end):hover { background:#eae3ff; color:#452888 }
.zoom button { min-width:32px; height:32px; font-size:18px }
.zoom button:nth-child(2) { min-width:46px; font-size:12px; font-variant-numeric:tabular-nums }
.viewport-controls button:disabled { opacity:.45; cursor:default }
.toolbar { flex-wrap:wrap }
.toolbar strong { flex:1; min-width:90px }
.toolbar :is(.next-start,.next-end,.expand,.exit-fullscreen) {
  display:grid; place-items:center; flex:none; width:40px; height:40px;
  border:1px solid var(--border); border-radius:9px; background:var(--panel); color:var(--ink)
}
.toolbar .expand { margin-left:auto }
.fullscreen {
  position:fixed; inset:0; margin:0; padding:0; border:0; width:100%; max-width:none;
  height:100%; height:100dvh; max-height:none; overflow:hidden; overscroll-behavior:contain
}
.fullscreen .editor {
  display:flex; flex-direction:column; width:100%; height:100%; border:0; border-radius:0;
  padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)
}
.fullscreen .toolbar { position:relative; flex:none; min-height:57px; padding:8px 60px 8px 12px }
.fullscreen .toolbar strong { overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
.fullscreen .exit-fullscreen { position:absolute; top:8px; right:10px }
.fullscreen :is(.context,.settings,.workflow-summary,.model-panels,#definition) { display:none }
/* Embedded diagrams may have an inline height limit supplied by the host. */
.fullscreen .canvas { flex:1; min-height:0; max-height:none !important }
.flow.measuring { position:absolute; visibility:hidden; pointer-events:none; top:0; left:0 }
.flow > * { position:absolute }
.flow > .placed, .flow > .final { width:max-content }
.flow > .wires { inset:0; width:100%; height:100%; color:var(--edge); pointer-events:none }
.wires > path, .crossing-icon path { stroke:currentColor; fill:none; stroke-width:var(--line); stroke-linejoin:round }
.wires > .traced { color:var(--accent) }
.flow > .traced, .activity:has(.copy:is(:hover,:focus-visible,[aria-pressed=true])), .running:is(:hover,:focus-visible) {
  --outline:var(--accent); --running-edge:var(--running-highlight); --waiting-edge:var(--waiting-highlight)
}
.outcome { --outlet:var(--edge) }
.outcome.traced { --outlet:var(--accent) }
.start-area { position:relative; display:flex; align-items:flex-end; justify-content:center; height:42px; min-width:94px }
.start-area .triggers { bottom:13px }
.placed:has(> .activity) { display:flex; flex-direction:column }
.activity { --badge-right:-8px; display:flex; position:relative; width:var(--card); min-width:0 }
.branch { width:var(--lane) }
.badge { flex-shrink:0 }
.copy { padding-top:19px }
.activity:has(.model, .step-count) .copy { padding-top:max(19px,var(--badge-room,19px)) }
.count { max-width:var(--lane); white-space:normal; flex-wrap:wrap; justify-content:center; line-height:1.25; text-align:center; gap:4px 6px }
.count > * { overflow-wrap:anywhere }
.count .wait:only-child { border:0; padding:0 }
.running[disabled],.queued[disabled] { cursor:default; color:var(--muted); background:var(--panel) }
.running[disabled] { font-size:10px }
.running[disabled]:hover,.queued[disabled]:hover { text-decoration:none }
.final { max-width:var(--card) }
.terminal { display:grid; place-items:center; gap:6px; max-width:var(--lane); text-align:center; font-size:12px }
.workflow-summary { display:flex; align-items:center; justify-content:space-between; gap:6px 14px; flex-wrap:wrap; padding:12px 18px; border-bottom:1px solid var(--border); background:var(--panel); font-size:12px }
.workflow-summary .totals { display:flex; flex-wrap:wrap; gap:5px 12px; color:var(--muted) }
.workflow-count:enabled { color:var(--ink); font-weight:550 }
.workflow-count:enabled:hover { text-decoration:underline }
.workflow-count:disabled { cursor:default }
.usage { width:100%; padding:5px 0; font-size:11.5px; display:grid; grid-template-columns:minmax(0,1fr); gap:6px; overflow-wrap:anywhere }
.usage-row { display:flex; align-items:center; flex-wrap:wrap; gap:2px 6px; border-top:1px solid var(--border); padding-top:6px }
.usage-row .account { display:block; color:var(--muted) }
.measurement { white-space:normal }
.step-metric { margin:0 }
.step-metric.usage { padding:0; line-height:1.4; text-align:left; font-size:inherit; font-weight:400 }
.step-metric .usage-row:first-child { padding-top:0; border-top:0 }
.usage-row > * { min-width:0; max-width:100% }
.annotation { display:flex; align-items:center; justify-content:center; gap:5px; flex-wrap:wrap; font-size:11px; margin-block:3px }
.comment { background:var(--panel); border:var(--line) solid var(--outline); padding:3px 7px; border-radius:9px; color:var(--accent) }
.activity > .comment {
  position:absolute; left:-17px; bottom:-1px; transform:translateY(50%); z-index:1;
  display:flex; align-items:center; justify-content:center; gap:2px; padding:0 4px;
  width:max-content; min-width:32px; height:32px;
  font-size:11px; font-weight:600; line-height:1.1; font-variant-numeric:tabular-nums
}
.activity > .comment > svg { flex:none; pointer-events:none }
.activity :is(.kind,.comment):active { --outline:var(--accent) }
.activity :is(.kind,.comment):focus-visible { outline-color:var(--accent); outline-offset:1px }
.mark { color:var(--accent); font-size:10px; font-weight:700; padding:2px 4px }
.activity > .mark { margin:0 14px 6px; align-self:flex-start }
.jive-added { outline:2px dashed var(--accent) }
.jive-removed { outline:2px dotted var(--accent) }
.jive-removed .name { text-decoration:line-through }
.jive-changed { outline:2px solid var(--accent) }
.activity:is(.jive-added,.jive-removed,.jive-changed) { outline:none }
.activity:is(.jive-added,.jive-removed,.jive-changed) > .task-outline { stroke:var(--accent) }
.jive-added > .task-outline { stroke-dasharray:5 3 }
.jive-removed > .task-outline { stroke-dasharray:1 3; stroke-linecap:round }
.inspect { cursor:pointer }
.line-handle { width:24px; height:14px; margin:auto; background:linear-gradient(var(--outline),var(--outline)) center/var(--line) 100% no-repeat }
.inspect:hover { text-decoration:underline }
#tasks li > div { min-width:0 }
#tasks .age { white-space:normal; max-width:46%; text-align:right }
.age span { display:block }
#hint { overflow-wrap:anywhere }
.settings { flex-wrap:wrap }
.context { flex-wrap:wrap; gap:6px }
@container (max-width:650px) {
  .toolbar { padding:8px 12px }
  .settings { gap:6px; padding:9px 12px }
  .settings button { padding:0 7px; flex:1; font-size:11.5px }
  .settings .segmented { flex-grow:1 }
  #key:not([hidden]) { padding:16px; grid-template-columns:1fr; gap:12px }
  .context,.workflow-summary { padding-inline:12px }
  .context button { padding-inline:6px }
  #units { font-size:11px; flex:1; min-width:100px }
  .branch .effects { margin-inline:10px }
  .branch .copy { padding:23px 10px 8px }
  .branch .name { font-size:13px }
  .branch .description { font-size:12px }
  .branch :is(.step-count,.model-group-label) { padding-inline:5px }
  .count .wait { flex-basis:100%; border:none; padding-left:0 }
}
@container (max-width:540px) {
  .fullscreen .toolbar strong { display:none }
  .toolbar:has(.expand) { gap:6px }
  .viewport-controls { gap:4px }
  .zoom button { min-width:28px }
  .settings [data-control=metric] { width:100% }
  .settings button { padding:0 5px }
  .branch .effect { display:grid; grid-template-columns:14px 1fr; row-gap:1px }
  .branch .target { grid-column:1/-1 }
  .branch .measurement { margin-left:0 }
  .branch .step-count { font-size:10px }
}
@container (max-width:365px) {
  .fullscreen .toolbar { padding-inline:6px 52px }
  .fullscreen .key-toggle { padding-inline:4px; gap:2px }
  .fullscreen .viewport-controls { gap:2px }
  .settings { padding-inline:7px }
  .settings button { font-size:11px; padding-inline:4px }
  .effects { margin-inline:12px }
  .copy { padding-left:13px; padding-top:20px }
}
@media (pointer:coarse) { .trigger { width:29px; height:29px } }
/* Keep a neighboring branch's icons clear of this count. */
.branch { --badge-right:-3px }
.activity:has(.model-stack) :is(.effects,.question,.mark) { margin-left:25px }
.activity:has(.model-stack) .copy { padding-left:25px }
@media (prefers-reduced-motion:reduce) { .editor * { transition:none } }

.light {
  color-scheme:light; --edge:var(--border); --panel:#faf9ff; --border:#d8d5e6; --muted:#59556e;
  --accent:#6442b3; --ink:#242138; background:white; border-color:var(--border);
  --running-edge:#73c1a6; --waiting-edge:#d58f9e; --running-highlight:#00865f; --waiting-highlight:#d02145
}
.light :is(.toolbar,.settings,.context,#definition,#key,#tasks,#tasks header,.segmented,#hint,#definition pre,#tasks header button) { background:var(--panel); border-color:var(--border); color:var(--ink) }
.light :is(.count,.step-count,.model-group-label,.badge) { background:var(--panel); color:var(--ink) }
.light .canvas { --dot:#d9d6e8; background:#f6f5fd }
.light .task-outline { fill:white }
.light .activity:has(.copy:hover,.copy[aria-pressed=true]) > .task-outline { fill:#eae3ff }
.light :is(.toolbar button,.context button,.settings button,#hint span,#definition summary,.task-id,.task-path,.age,.empty,.missing,.zero) { color:var(--muted) }
.light :is(.effect,.target,.guard,.model .glyph,.queued,.question) { color:#53339b }
.light .model [data-symbol=anthropic] { color:#b13e13 }
.light :is(.measurement,.wait) { color:#225984 }
.light :is(.effect,.segmented button,.key-toggle):hover,.light [aria-pressed=true]:not(.copy) { background:#eae3ff; color:#452888; border-color:#9877e0; box-shadow:none }
.light :is(.badge:not(.model),.comment):is(:hover,:focus-visible), .light .badge[aria-describedby] { background:#eae3ff; color:#452888 }
.light .kind:is(:hover,:focus-visible,[aria-describedby]) { --outline:var(--accent) }
.light .start,.light .end::after { background:#312655 }
.traced .end::after, .end.traced::after { background:var(--accent) }
.light .merge-icon { --routing-fill:#eeeafa }
.light .outcome { --outcome-fill:#f5f2ff; color:#53339b }
.light .count[data-edge] .queued:not(.zero,[disabled]) { color:#983145; background:#ffe8ec; border-color:var(--waiting-edge) }
.light .count .queued.zero { color:var(--muted); background:var(--panel); border-color:var(--outline) }
.light .running:enabled:not(.zero) { background:#daf8ed; color:#175a44 }
.light :is(#tasks li,#hint li,#hint::after,.wait,#key p) { border-color:var(--border) }
`;
