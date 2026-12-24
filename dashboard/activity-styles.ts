export const activityStyles = `
.editor {
  --edge: #9696b3; --panel: #1c1c2a; --border: #39394b; --muted: #adaec4;
  --accent: #b8a7ff; --ink: #f4f3fc; --line: 1.5px; --radius: 13px;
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
#key:not([hidden]) { display:grid; grid-template-columns:1fr 1fr; gap:15px 24px; background:#191925; padding:19px 24px 16px; border-bottom:1px solid #373548 }
.key-item { display:flex; gap:11px; align-items:flex-start }
.key-item .glyph { font-size:18px }
.key-item strong { display:block; font-size:13px; font-weight:600; margin-bottom:2px }
.key-item span, #key p { color:var(--muted); font-size:12px }
#key p { margin:0; padding-top:12px; border-top:1px solid #343345; grid-column:1/-1 }
#hint { position:absolute; z-index:4; width:max-content; max-width:min(240px,calc(100% - 24px)); padding:10px 13px; border-radius:10px; border:1px solid #56516b; background:#292738; box-shadow:0 5px 20px #0005; pointer-events:none; font-size:12px; line-height:1.45 }
#hint strong { font-weight:600 }
#hint span { display:block; color:#c1bfd4; margin-top:2px }
#hint::after { content:""; width:9px; height:9px; position:absolute; left:var(--pointer); bottom:-6px; transform:translateX(-50%) rotate(45deg); border:1px solid #56516b; border-width:0 1px 1px 0; background:inherit }
#hint.below::after { bottom:auto; top:-6px; transform:translateX(-50%) rotate(225deg) }
.canvas {
  --dot: #49465966;
  background:
    radial-gradient(ellipse at 5% 0%, #472c872b, transparent 58%),
    radial-gradient(ellipse at 95% 100%, #42357b22, transparent 55%), #101019;
  padding: 14px 0 21px;
}
.start { width:15px; height:15px; background:#f0ebff; border-radius:50%; box-shadow:0 0 0 5px #ad93ff13,0 0 18px #a786fc30 }
.triggers, .badges { display:flex; gap:4px; position:absolute; align-items:flex-start }
.triggers { right:calc(50% + 11px); bottom:calc(50% + 5px) }
.glyph { display:grid; place-items:center; color:var(--accent); width:1em; height:1em; flex-shrink:0 }
.badge { display:grid; place-items:center; position:relative; width:31px; height:31px; font-size:17px; border-radius:10px; border:1px solid #5c507d; background:linear-gradient(130deg,#383050,#2c2743); box-shadow:0 3px 7px #09051238,inset 0 1px #dfd1ff13; transition:background .14s,border-color .14s }
.badge::before { content:""; position:absolute; inset:-2px }
.trigger { width:25px; height:25px; font-size:15px; border-radius:8px; border-color:#514769; background:linear-gradient(130deg,#322b48,#252237) }
.badges { left:-10px; top:-12px; z-index:1 }
.model { width:25px; height:25px; margin-top:0; border-radius:50%; font-size:15px; background:#29273a; border-color:#62587d }
.model .glyph { color:#e6deff }
.model + .model { border-color:#48465c; background:#20202e }
.model + .model .glyph { color:#adacc3 }
.badge:hover, .badge[aria-describedby] { border-color:#a68aff; background:#4a3b6c }
.badge:hover .glyph, .badge[aria-describedby] .glyph { color:#fff }
.copy {
  width:100%; text-align:left; padding:15px 14px 11px 25px; border-radius:var(--radius); border:1px solid #414052;
  background:linear-gradient(112deg,#20202e,#1c1b29); box-shadow:inset 0 1px #ffffff04,0 5px 14px #05050c29;
  transition:border-color .16s,box-shadow .16s,background .16s;
  display:grid; align-content:center; gap:3px; min-width:0; overflow-wrap:anywhere
}
.name { font-size:14px; font-weight:620; letter-spacing:-.012em }
.description { color:var(--muted); font-size:12.5px; line-height:1.4 }

.settings { justify-content:space-between; padding:8px 18px 11px; gap:8px; border-bottom:1px solid #313045; background:#171621 }
.setting > span { display:block; font-size:11.5px; color:#c6c4d6; margin:0 0 5px 3px; font-weight:500 }
.settings button { white-space:nowrap; font-size:12px; padding:0 11px; height:30px }
.route-icon { flex-shrink:0; width:13px; height:13px; border:1.5px solid var(--accent); margin:3px; transform:rotate(45deg) }
#hint ul { list-style:none; padding:0; margin:0 }
#hint li+li { margin-top:8px; border-top:1px solid #4e4a63; padding-top:8px }
.step-count, .count, .step-metric { font-variant-numeric:tabular-nums; font-size:11px; border-radius:7px; border:1px solid; padding:4px 8px }
.step-count, .count { line-height:1; font-weight:550 }
.step-count { position:absolute; right:var(--badge-right); top:-11px; max-width:calc(100% - 32px); overflow-wrap:anywhere; color:#a2f4d9; border-color:#326452; background:#173b34; z-index:1 }
.running:hover, .running[aria-describedby] { background:#255a4c; color:#f2fffa; border-color:#82d9b8 }
.count { position:relative; display:flex; align-items:center; gap:7px; color:#d0cde4; background:#201f30; border-color:#3c394f; padding:4px 8px; z-index:1 }
.count::before, .running::before { content:""; position:absolute; inset:-4px }
.movement { color:#bfbcd2; border-color:#343248; background:#191827 }
.guard { color:#d3bfff; font-weight:650; padding-right:7px; border-right:1px solid #5a526f }
.end { width:23px; height:23px; border-radius:50%; border:2px solid #e9e7f8; display:grid; place-items:center }
.end::after { content:""; width:11px; height:11px; border-radius:50%; background:#e9e7f8 }
.diamond, .merge-icon { --routing-fill:#242136 }
.diamond { display:grid; place-items:center; width:calc(2 * var(--radius-x)); height:calc(2 * var(--radius-y)); position:relative; margin:0 auto; background:var(--edge); clip-path:polygon(50% 0, 100% 50%, 50% 100%, 0 50%) }
.diamond::before { content:""; position:absolute; inset:1.5px 3px; background:var(--routing-fill); clip-path:inherit }
.merge-icon { width:max-content; flex-shrink:0 }
.merge-icon svg { display:block; overflow:visible; fill:var(--routing-fill); stroke:var(--edge); stroke-width:var(--line) }
.key-item .merge-icon svg { width:20px; height:15px; margin-top:2px; stroke:var(--accent); stroke-width:2.4 }
.question { position:relative; text-align:center; max-width:64px; line-height:1.2; font-size:12px; font-weight:600; color:#f2edff }
.glyph img { width:100%; height:100%; border-radius:50% }
[data-symbol=typesafe] { font-size:19px }
.context { display:flex; align-items:center; justify-content:space-between; gap:9px; padding:10px 18px; background:#171621; border-bottom:1px solid #313045 }
.context button { font-size:11px; line-height:1; padding:6px 9px; white-space:nowrap; color:var(--muted); border-radius:6px }
.context button:hover { color:white }
.context .segmented { flex-shrink:0 }
#units { color:var(--muted); font-size:11.5px }
.activity { flex-direction:column; border:1px solid #414052; border-radius:var(--radius); background:linear-gradient(112deg,#20202e,#1c1b29); box-shadow:inset 0 1px #ffffff04,0 5px 14px #05050c29 }
.copy { background:none; border:none; box-shadow:none; padding-bottom:6px; flex:1 }
.activity:has(.copy:hover) { border-color:#766898; background:#272539 }
.activity:has(.copy[aria-pressed=true]) { border-color:#a68aff; background:#29243c; box-shadow:0 0 0 1px #9d82feaa,0 0 24px #8352ff2e }
.effects { min-width:0; margin:0 14px 8px 25px }
.effects:empty:has(+ .step-metric) { display:none }
.effect { display:flex; align-items:center; gap:4px; font-size:11.5px; color:#ccbbff; min-height:23px; border-radius:4px; text-align:left; max-width:100%; overflow-wrap:anywhere }
.effect:hover, .effect[aria-describedby] { color:#fff; background:#493d6a }
.effect .glyph { font-size:14px }
.target { color:#e4dcff; font-weight:540 }
.measurement { color:#c4e2ff; font-variant-numeric:tabular-nums; font-weight:570; margin-left:auto; white-space:nowrap }
.missing { color:#aaa8bf; font-weight:400; font-size:11px }
.count::before { content:none }
.queued { position:relative; font-weight:600; color:#eeeaff; border-radius:3px }
.queued::after { content:""; position:absolute; inset:-7px -5px }
.queued:hover { text-decoration:underline }
.zero { color:#bbb8cc }
.running.zero { background:#232230; border-color:#524e67 }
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
.zoom { margin-left:auto; flex:none }
.zoom button { min-width:32px; height:32px; font-size:18px }
.zoom button:nth-child(2) { min-width:46px; font-size:12px; font-variant-numeric:tabular-nums }
.zoom button:disabled { opacity:.45; cursor:default }
.toolbar { flex-wrap:wrap }
.toolbar strong { flex:1; min-width:90px }
.flow.measuring { position:absolute; visibility:hidden; pointer-events:none; top:0; left:0 }
.flow > * { position:absolute }
.flow > .placed, .flow > .final { width:max-content }
.flow > .wires { inset:0; width:100%; height:100%; color:var(--edge); pointer-events:none }
.wires > path, .crossing-icon path { stroke:currentColor; fill:none; stroke-width:1.5; stroke-linejoin:round }
.tracing .wires { color:var(--accent) }
.tracing .wires > path:not(.traced) { color:var(--edge); opacity:.45 }
.wires .traced { stroke-width:3.5; filter:drop-shadow(0 0 2px var(--panel)) }
.flow .traced :is(.activity,.count,.start,.end), .traced:is(.count,.end) { box-shadow:0 0 0 3px var(--accent) }
.traced .diamond { background:var(--accent) }
.traced .diamond::before { inset:4px 6px }
.traced.merge svg { stroke:var(--accent); stroke-width:3.5 }
.traced .line-handle, .traced.line-handle { background:linear-gradient(var(--accent),var(--accent)) center/3.5px 100% no-repeat }
.start-area { position:relative; display:flex; align-items:flex-end; justify-content:center; height:42px; min-width:94px }
.start-area .triggers { bottom:13px }
.placed:has(> .activity) { display:flex; flex-direction:column }
.activity { --badge-right:-8px; display:flex; position:relative; width:var(--card); min-width:0 }
.branch { width:var(--lane) }
.badges { max-width:calc(100% - 75px); flex-wrap:wrap }
.badge { flex-shrink:0 }
.copy { padding-top:19px }
.activity:has(.model, .step-count) .copy { padding-top:max(19px,var(--badge-room,19px)) }
.count { max-width:var(--lane); white-space:normal; flex-wrap:wrap; justify-content:center; line-height:1.25; text-align:center; gap:4px 6px }
.count > * { overflow-wrap:anywhere }
.count .wait:only-child { border:0; padding:0 }
.guard { border:none; padding:0 }
.running[disabled],.queued[disabled] { cursor:default; color:var(--muted); background:var(--panel); border-color:var(--border) }
.running[disabled] { font-size:10px }
.running[disabled]:hover,.queued[disabled]:hover { text-decoration:none }
.final { max-width:var(--card) }
.terminal { display:grid; place-items:center; gap:6px; max-width:var(--lane); text-align:center; font-size:12px }
.diamond { height:auto; min-height:66px; width:min(180px,var(--card)); padding:var(--question-room,17px) 0 }
.question { width:48%; max-width:none }
.workflow-summary { display:flex; align-items:center; justify-content:space-between; gap:6px 14px; flex-wrap:wrap; padding:12px 18px; border-bottom:1px solid var(--border); background:var(--panel); font-size:12px }
.workflow-summary .totals { display:flex; flex-wrap:wrap; gap:5px 12px; color:var(--muted) }
.workflow-count:enabled { color:var(--ink); font-weight:550 }
.workflow-count:enabled:hover { text-decoration:underline }
.workflow-count:disabled { cursor:default }
.usage { width:100%; padding:5px 0; font-size:11.5px; display:grid; gap:6px }
.usage-row { display:flex; align-items:center; flex-wrap:wrap; gap:2px 6px; border-top:1px solid var(--border); padding-top:6px }
.usage-row .account { display:block; color:var(--muted) }
.measurement { white-space:normal }
.activity > .step-metric {
  align-self:flex-end; width:fit-content; max-width:calc(100% - 6px); min-width:0;
  margin:2px var(--badge-right) -11px 0; line-height:1.25; z-index:1;
  background:#232230; border-color:#524e67; overflow-wrap:anywhere
}
.step-metric.usage { grid-template-columns:minmax(0,1fr); padding:5px 8px; line-height:1.4 }
.step-metric .usage-row:first-child { padding-top:0; border-top:0 }
.step-metric .usage-row > * { min-width:0; max-width:100% }
.annotation { display:flex; align-items:center; justify-content:center; gap:5px; flex-wrap:wrap; font-size:11px; margin-block:3px }
.comment { background:var(--panel); border:1px solid var(--edge); padding:3px 7px; border-radius:9px; color:var(--accent) }
.mark { color:var(--accent); font-size:10px; font-weight:700; padding:2px 4px }
.jive-added { outline:2px dashed var(--accent) }
.jive-removed { outline:2px dotted var(--accent) }
.jive-removed .name { text-decoration:line-through }
.jive-changed { outline:2px solid var(--accent) }
.inspect { cursor:pointer }
.line-handle { width:24px; height:14px; margin:auto; background:linear-gradient(var(--edge),var(--edge)) center/1.5px 100% no-repeat }
.line-handle.inspect:hover { background-size:3px 100% }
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
  .branch .badges { left:-5px; top:-11px; gap:3px }
  .branch .kind { width:27px; height:27px; border-radius:8px; font-size:15px }
  .branch { --badge-right:-5px }
  .branch .step-count, .branch .step-metric { padding-inline:5px }
  .count .wait { flex-basis:100%; border:none; padding-left:0 }
}
@container (max-width:540px) {
  .settings [data-control=metric] { width:100% }
  .settings button { padding:0 5px }
  .branch .effect { display:grid; grid-template-columns:14px 1fr; row-gap:1px }
  .branch .target { grid-column:1/-1 }
  .branch .measurement { margin-left:0 }
  .branch .step-count { font-size:10px }
  .branch .model { width:23px; height:23px }
  .branch .badges { max-width:calc(100% - 84px) }
}
@container (max-width:365px) {
  .settings { padding-inline:7px }
  .settings button { font-size:11px; padding-inline:4px }
  .effects { margin-inline:12px }
  .copy { padding-left:13px; padding-top:20px }
}
@media (pointer:coarse) { .trigger { width:29px; height:29px } }
@media (prefers-reduced-motion:reduce) { .editor * { transition:none } }

.light { color-scheme:light; --edge:#78748c; --panel:#faf9ff; --border:#d8d5e6; --muted:#59556e; --accent:#6442b3; --ink:#242138; background:white; border-color:var(--border) }
.light :is(.toolbar,.settings,.context,#definition,#key,#tasks,#tasks header,.segmented,.count,.running.zero,.model,.badge,.activity,#hint,#definition pre,#tasks header button) { background:var(--panel); border-color:var(--border); color:var(--ink) }
.light .canvas { --dot:#d9d6e8; background:#f6f5fd }
.light .activity { box-shadow:0 3px 12px #3927650b; background:white; border-color:#c8c3db }
.light .activity > .step-metric { background:var(--panel); border-color:var(--border) }
.light :is(.toolbar button,.context button,.settings button,#hint span,#definition summary,.task-id,.task-path,.age,.empty,.missing,.zero) { color:var(--muted) }
.light :is(.effect,.target,.guard,.model .glyph,.queued,.question,.model + .model .glyph) { color:#53339b }
.light :is(.measurement,.wait) { color:#225984 }
.light :is(.badge,.effect,.segmented button,.key-toggle):hover,.light [aria-pressed=true]:not(.copy),.light .activity:has(.copy[aria-pressed=true]) { background:#eae3ff; color:#452888; border-color:#9877e0; box-shadow:none }
.light .badge:hover .glyph { color:#452888 }
.light .start,.light .end::after { background:#312655 }
.light .end { border-color:#312655 }
.light :is(.diamond,.merge-icon) { --routing-fill:#eeeafa }
.light .step-count:not([disabled],.zero) { background:#daf8ed; border-color:#73c1a6; color:#175a44 }
.light :is(#tasks li,#hint li,#hint::after,.wait,#key p) { border-color:var(--border) }
`
