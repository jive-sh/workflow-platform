export const modelPanelStyles = `
.model-panels:not(:empty) {
  --chosen: #192e31; --active: var(--running-highlight);
  border-top: 1px solid var(--border); padding: 0 16px 16px; font-size: 13px;
}
.light .model-panels:not(:empty) { --chosen: #e2f7ef; --active: #175a44 }
.model-panels section { padding-top: 15px; max-width: 920px; margin: auto }
.model-panels header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px; margin-bottom: 9px }
.model-panels h2, .model-panels h3 { margin: 0; font-weight: 600; font-size: 14px }
.model-panels h3 { font-size: 13px; margin-top: 2px }
.model-list, .model-group ol { list-style: none; margin: 0; padding: 0; min-width: 0 }
.model-list { border: 1px solid var(--border); border-radius: 10px; background: var(--panel) }
.model-list > * + * { border-top: 1px solid var(--border) }
.model-group, .step-assignment { display: grid; align-items: center; gap: 14px; padding: 9px 12px }
.model-group { grid-template-columns: 26% minmax(0,1fr) }
.model-choice {
  display: grid; grid-template-columns: 18px minmax(0,1fr) 54px 34%; align-items: center;
  padding: 6px 5px; gap: 7px; border: 1px solid transparent; border-radius: 8px;
}
.model-choice + .model-choice { margin-top: 2px }
.model-choice[aria-current] { background: var(--chosen); border-color: var(--running-edge) }
.model-rank, .model-allowance { font-variant-numeric: tabular-nums; font-size: 12px }
.model-rank { text-align: center; color: var(--muted) }
.model-choice[aria-current] .model-rank, .model-active { color: var(--active) }
.model-active { display: flex; align-items: center; gap: 5px; font-size: 12px }
.model-active::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor }
.model-allowance { grid-column: 4; white-space: pre-line }
.model-identity { display: flex; align-items: center; gap: 7px; min-width: 0 }
.model-identity .glyph { font-size: 21px }
.model-identity .glyph[data-symbol=anthropic] { color: #ffad80 }
.light .model-identity .glyph[data-symbol=anthropic] { color: #bb4a1a }
.model-identity .glyph[data-symbol=openai] { color: var(--ink) }
.model-panels header span, .group-kind, .step-kind, .model-connector, .model-status {
  display: block; color: var(--muted); font-weight: 400; font-size: 12px;
}
.step-assignment { grid-template-columns: repeat(3,minmax(0,1fr)); padding-block: 11px }
.step-name { font-weight: 550 }
.step-assignment > :first-child .glyph {
  width: 30px; height: 30px; padding: 5px; border-radius: 9px; border: 1px solid var(--edge);
  background: color-mix(in srgb, var(--accent) 12%, var(--panel));
}
@container (max-width:675px) {
  .model-panels:not(:empty) { padding: 0 10px 10px }
  .model-group, .step-assignment { padding: 9px; gap: 7px }
  .model-group { grid-template-columns: minmax(0,1fr) }
  .step-assignment { grid-template-columns: repeat(2,minmax(0,1fr)) }
  .step-assignment > :last-child { grid-column: 1/-1; margin-left: 37px }
}
@container (max-width:490px) {
  .model-choice { grid-template-columns: 16px minmax(0,1fr) 54px; padding: 6px 3px; gap: 3px 4px }
  .model-allowance { grid-column: 2/-1; margin-left: 28px }
}
@container (max-width:340px) {
  .step-assignment { grid-template-columns: minmax(0,1fr) }
  .assigned-group { margin-left: 37px }
  .model-choice { grid-template-columns: 16px minmax(0,1fr) }
  .model-active { grid-column: 2; margin-left: 28px }
}
`;
