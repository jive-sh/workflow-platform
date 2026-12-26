// The pie beside the task list: the selected metric split across a workflow's steps. Every slice of 8% or more is
// labelled on the pie with its step's name and value in words, and the list under it names every slice with its value
// and share, so no slice is told apart by
// colour alone. At most six steps get their own slice; the rest are added up as "other steps".

import { Array as Arr, Option } from "effect";

export interface PieSlice {
  /** The graph step ID that opens its panel. None for "other steps". */
  readonly maybeStep: Option.Option<string>;
  readonly label: string;
  readonly value: number;
  /** The value in words with its unit, as the badges write it. */
  readonly words: string;
}

/** The reference palette's categorical slots 1 to 6, stepped for the dark and the light surface, and a gray for "other steps". */
const SLOTS = {
  dark: ["#3987e5", "#d95926", "#199e70", "#c98500", "#d55181", "#0ca30c"],
  light: ["#2a78d6", "#eb6834", "#1baf7a", "#eda100", "#e87ba4", "#008300"],
} as const;
const OTHER = { dark: "#8a8f8b", light: "#9a9c98" } as const;
const MOST_SLICES = 6;
/** A slice this share of the whole or larger is labelled on the pie; every slice is named in the list under it. */
const LABELLED_SHARE = 0.08;

/** "52%", or "under 1%" for a share that rounds to nothing. */
const percent = (share: number): string => (share > 0 && share < 0.005 ? "under 1%" : `${Math.round(share * 100)}%`);

const escape = (text: string): string => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/** The six largest steps, then the rest added up, with the words `wordsOf` gives a total. */
export const topSlices = (input: { readonly slices: ReadonlyArray<PieSlice>; readonly wordsOf: (value: number) => string }): ReadonlyArray<PieSlice> => {
  const sorted = [...input.slices].filter((slice) => slice.value > 0).sort((a, b) => b.value - a.value);
  if (sorted.length <= MOST_SLICES + 1) return sorted;
  const rest = sorted.slice(MOST_SLICES).reduce((total, slice) => total + slice.value, 0);
  return [...sorted.slice(0, MOST_SLICES), { maybeStep: Option.none(), label: "other steps", value: rest, words: input.wordsOf(rest) }];
};

const point = (input: { readonly angle: number; readonly radius: number }) => ({
  x: 230 + input.radius * Math.sin(input.angle),
  y: 130 - input.radius * Math.cos(input.angle),
});

/** The pie's HTML: a heading, the SVG with a label per slice, and the list of values and shares. */
export const pieHtml = (input: {
  readonly title: string;
  readonly slices: ReadonlyArray<PieSlice>;
  readonly dark: boolean;
  readonly empty: string;
}): string => {
  const total = input.slices.reduce((sum, slice) => sum + slice.value, 0);
  if (total === 0) return `<h3>${escape(input.title)}</h3><p class="jive-empty">${escape(input.empty)}</p>`;
  const mode = input.dark ? "dark" : "light";
  const colourOf = (slice: PieSlice, index: number) =>
    Option.getOrElse(
      Option.flatMap(slice.maybeStep, () => Arr.get(SLOTS[mode], index)),
      () => OTHER[mode],
    );
  const surface = input.dark ? "#22262a" : "#ffffff";
  const ink = input.dark ? "#e3e7e4" : "#16201a";
  let start = 0;
  const marks = input.slices.map((slice, index) => {
    const sweep = (slice.value / total) * Math.PI * 2;
    const end = start + sweep;
    const middle = start + sweep / 2;
    const from = point({ angle: start, radius: 80 });
    const to = point({ angle: end, radius: 80 });
    const shape =
      input.slices.length === 1
        ? `<circle cx="230" cy="130" r="80" fill="${colourOf(slice, index)}" stroke="${surface}" stroke-width="2"/>`
        : `<path d="M 230 130 L ${from.x} ${from.y} A 80 80 0 ${sweep > Math.PI ? 1 : 0} 1 ${to.x} ${to.y} Z" fill="${colourOf(slice, index)}" stroke="${surface}" stroke-width="2"/>`;
    // Each slice's name and value sit outside it, on a short line from its middle, on the side it points to.
    const edge = point({ angle: middle, radius: 82 });
    const elbow = point({ angle: middle, radius: 96 });
    const right = Math.sin(middle) >= 0;
    const textX = elbow.x + (right ? 6 : -6);
    const label =
      slice.value / total < LABELLED_SHARE
        ? ""
        : `<line x1="${edge.x}" y1="${edge.y}" x2="${elbow.x}" y2="${elbow.y}" stroke="${ink}" stroke-width="1"/>
      <text x="${textX}" y="${elbow.y - 2}" text-anchor="${right ? "start" : "end"}" fill="${ink}" font-size="11" font-weight="bold">${escape(slice.label)}</text>
      <text x="${textX}" y="${elbow.y + 11}" text-anchor="${right ? "start" : "end"}" fill="${ink}" font-size="11">${escape(slice.words)}</text>`;
    start = end;
    const target = Option.match(slice.maybeStep, {
      onNone: () => "",
      onSome: (step) => ` data-step="${escape(step)}" class="jive-slice" role="button" tabindex="0"`,
    });
    return `<g${target}><title>${escape(`${slice.label}: ${slice.words}, ${percent(slice.value / total)}`)}</title>${shape}${label}</g>`;
  });
  const rows = input.slices
    .map(
      (slice, index) => `<li${Option.match(slice.maybeStep, { onNone: () => "", onSome: (step) => ` data-step="${escape(step)}" class="jive-slice"` })}>
        <span class="jive-swatch" style="background:${colourOf(slice, index)}"></span>
        <span class="jive-slice-name">${escape(slice.label)}</span>
        <span class="jive-slice-value">${escape(slice.words)}, ${percent(slice.value / total)}</span></li>`,
    )
    .join("");
  return `<h3>${escape(input.title)}</h3>
    <svg class="jive-pie" viewBox="0 0 460 260" width="100%" font-family="Arial, sans-serif">${marks.join("")}</svg>
    <ul class="jive-slices">${rows}</ul>`;
};
