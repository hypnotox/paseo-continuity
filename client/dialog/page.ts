import type { HistoryRow, Reading } from "../../shared/history.ts";
import type { Counts, StatsView } from "../../shared/session-stats.ts";
import { historyPlot } from "./chart.ts";
import { drawPlot, indexAt } from "./draw.ts";
import type { Colors, DialogMessage } from "./messages.ts";

function element(id: string) {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing session element ${id}`);
  return node;
}

function text(id: string, value?: string) {
  const node = element(id);
  node.hidden = !value;
  node.textContent = value ?? "";
}

const chart = element("chart");
const canvasNode = element("canvas");
if (!(canvasNode instanceof HTMLCanvasElement)) throw new Error("Missing session canvas");
const canvas = canvasNode;
const tooltip = element("tooltip");
const number = new Intl.NumberFormat("en", { maximumFractionDigits: 0 });
const stamp = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});
const percent = (used: number, max: number) => `${Math.round((used * 100) / max)}%`;
const tokens = (used: number, max: number | null) =>
  max === null
    ? `${number.format(used)} tokens`
    : `${number.format(used)} of ${number.format(max)} tokens`;
const levels = {
  low: "statusSuccess",
  medium: "accent",
  high: "statusWarning",
  critical: "statusDanger",
} as const;

let stats: StatsView | undefined;
let colors: Colors | undefined;
let connected = true;
let historyFailed = false;
let loaded = false;
let partial = false;
let rows: HistoryRow[] = [];
let plot = historyPlot([]);
let selected: number | undefined;

function draw() {
  if (chart.hidden || !colors) return;
  const px = drawPlot(canvas, plot, colors, selected);
  const index = selected ?? plot.readings.length - 1;
  const row = plot.readings[index];
  if (!row) return;
  const [at, used, max, level] = row;
  const time = stamp.format(at);
  const value = `${tokens(used, max)}${max === null ? "" : ` · ${percent(used, max)}`}`;
  chart.setAttribute("aria-valuemax", String(plot.readings.length));
  chart.setAttribute("aria-valuenow", String(index + 1));
  chart.setAttribute("aria-valuetext", `${time}, ${value}, ${level} pressure`);
  tooltip.hidden = selected === undefined;
  if (tooltip.hidden || px === undefined) return;
  text("stamp", `${time} · ${level} pressure`);
  text("detail", value);
  const limit = canvas.clientWidth - tooltip.offsetWidth;
  tooltip.style.left = `${Math.max(0, Math.min(limit, px - tooltip.offsetWidth / 2))}px`;
}

function usage(current: Reading | undefined, window: StatsView["window"], theme: Colors) {
  const raw = !current && !plot.markers.length ? window : undefined;
  const used = current?.[1] ?? raw?.usedTokens;
  const max = current?.[2] ?? raw?.maxTokens ?? null;
  text("heading", raw ? "Context window" : "Context used");
  const level = current?.[3];
  text("pressure", level ? `${level[0]?.toUpperCase()}${level.slice(1)} pressure` : undefined);
  if (level) element("pressure").style.setProperty("--level", theme[levels[level]]);
  text(
    "amount",
    used === undefined ? undefined : max === null ? number.format(used) : percent(used, max),
  );
  text(
    "tokens",
    used === undefined ? undefined : max === null ? "tokens · limit unknown" : tokens(used, max),
  );
  const last = plot.markers.at(-1)?.[1];
  if (raw)
    text(
      "message",
      "Paseo reports window usage. Pressure and history need the sensing integration.",
    );
  else if (current || historyFailed) text("message");
  else if (!loaded) text("message", "Loading readings…");
  else if (last) text("message", `Waiting for the first reading after ${last}.`);
  else
    text("message", "No context readings yet. Check that the sensing integration is up to date.");
}

function counts(prefix: string, values: Counts) {
  text(`${prefix}Steps`, number.format(values.steps));
  text(`${prefix}Compactions`, number.format(values.compactions));
  text(`${prefix}Handoffs`, number.format(values.handoffs));
}

function render() {
  if (!stats || !colors) return;
  element("panel").style.visibility = "visible";
  text("problem", stats.problem);
  text("operation", stats.problem ? undefined : stats.operation);
  usage(plot.current, stats.window, colors);
  element("counts").hidden = Boolean(stats.countsUnavailable);
  counts("recent", stats.sinceInput);
  counts("total", stats.session);
  chart.hidden = !plot.readings.length;
  element("inspect").hidden = chart.hidden;
  element("legend").hidden = chart.hidden || !plot.markers.length;
  element("compactKey").hidden = !plot.markers.some((row) => row[1] === "compaction");
  element("handoffKey").hidden = !plot.markers.some((row) => row[1] === "handoff");
  text(
    "warning",
    !connected || historyFailed
      ? "Updates paused. Reopen session activity to reconnect."
      : partial
        ? "Some earlier readings are unavailable."
        : undefined,
  );
  draw();
}

function select(index: number | undefined) {
  selected = index;
  draw();
}

chart.addEventListener("pointermove", (e) => {
  if (e.pointerType !== "touch") select(indexAt(plot, canvas, e.clientX));
});
chart.addEventListener("pointerdown", (e) => select(indexAt(plot, canvas, e.clientX)));
chart.addEventListener("pointerleave", (e) => {
  if (e.pointerType !== "touch") select(undefined);
});
chart.addEventListener("focus", () => select(selected ?? plot.readings.length - 1));
chart.addEventListener("blur", () => select(undefined));
chart.addEventListener("keydown", (event) => {
  const last = plot.readings.length - 1;
  const current = selected ?? last;
  switch (event.key) {
    case "ArrowLeft":
    case "ArrowDown":
      select(Math.max(0, current - 1));
      break;
    case "ArrowRight":
    case "ArrowUp":
      select(Math.min(last, current + 1));
      break;
    case "Home":
      select(0);
      break;
    case "End":
      select(last);
      break;
    default:
      return;
  }
  event.preventDefault();
});
// Keyboard events inside the sandbox do not bubble to Paseo's modal.
window.addEventListener("keydown", (event) => {
  if (event.key === "Escape") window.parent.postMessage("close", "*");
});
new ResizeObserver(draw).observe(canvas);
// Measure the visible panel. The host can include collapsed details in its automatic height.
const panel = element("panel");
new ResizeObserver(() => {
  window.parent.postMessage(Math.ceil(panel.getBoundingClientRect().height), "*");
}).observe(panel);

// The parent sends validated batches independently from the small live stats view.
window.addEventListener("message", (event: MessageEvent<DialogMessage>) => {
  const msg = event.data;
  if (!msg) return;
  if (msg.kind === "stats") {
    stats = msg.view;
    colors = msg.colors;
    connected = msg.connected;
    for (const [key, value] of Object.entries(colors))
      document.documentElement.style.setProperty(`--${key}`, value);
  } else if (msg.kind === "history") {
    const { batch } = msg;
    if (batch.reset) {
      rows = [];
      selected = undefined;
      loaded = false;
      historyFailed = false;
    }
    rows.push(...batch.rows);
    if (!batch.done) return;
    const inspected = selected === undefined ? undefined : plot.readings[selected];
    plot = historyPlot(rows);
    if (inspected) selected = plot.readings.indexOf(inspected);
    partial = batch.partial;
    loaded = true;
  } else if (msg.kind === "disconnected") historyFailed = true;
  else return;
  render();
});
window.parent.postMessage("ready", "*");
