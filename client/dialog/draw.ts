import { nearestReading, type Plot, positionAt, readingValue } from "./chart.ts";
import type { Colors } from "./messages.ts";

const left = 44;
const right = 7;

export function indexAt(plot: Plot, canvas: HTMLCanvasElement, clientX: number): number {
  const box = canvas.getBoundingClientRect();
  const fraction = (clientX - box.left - left) / Math.max(1, box.width - left - right);
  return nearestReading(plot.readings, plot.start + fraction * (plot.end - plot.start));
}

/** Label actual wall time. Use seconds for short runs and dates across days. */
function timeLabels(plot: Plot) {
  const span = plot.end - plot.start;
  const day = new Date(plot.start).toDateString() !== new Date(plot.end).toDateString();
  return new Intl.DateTimeFormat(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    ...(span < 180000 ? { second: "2-digit" } : {}),
    ...(day ? { month: "short", day: "numeric" } : {}),
  });
}

const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

/** Draw each observation at its elapsed time. Returns the cursor's horizontal position. */
export function drawPlot(
  canvas: HTMLCanvasElement,
  plot: Plot,
  colors: Colors,
  selected: number | undefined,
) {
  const ctx = canvas.getContext("2d");
  const width = canvas.clientWidth,
    height = canvas.clientHeight;
  if (!ctx || width <= left + right || !plot.readings.length) return;
  const ratio = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  ctx.scale(ratio, ratio);
  const x = (at: number) => left + positionAt(at, plot) * (width - left - right);
  const top = 13,
    bottom = height - 25;
  const y = (value: number) => bottom - (value / plot.ceiling) * (bottom - top);
  const line = (x1: number, y1: number, x2: number, y2: number) => {
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
  };
  ctx.font = "11px system-ui, sans-serif";
  ctx.textBaseline = "middle";
  ctx.textAlign = "right";
  ctx.fillStyle = colors.foregroundMuted;
  ctx.strokeStyle = colors.border;
  for (const fraction of [0, 0.5, 1]) {
    const value = plot.ceiling * fraction;
    const dy = Math.round(y(value)) + 0.5;
    line(left, dy, width - right, dy);
    ctx.fillText(
      plot.unit === "percent" ? `${Math.round(value)}%` : compact.format(value),
      left - 9,
      dy,
    );
  }
  const time = timeLabels(plot);
  const count =
    plot.start === plot.end
      ? 1
      : ctx.measureText(time.format(plot.start)).width * 3.8 > width - left - right
        ? 2
        : 3;
  for (let i = 0; i < count; i++) {
    const at = count === 1 ? plot.start : plot.start + ((plot.end - plot.start) * i) / (count - 1);
    ctx.textAlign =
      count === 1 ? "center" : i === 0 ? "left" : i === count - 1 ? "right" : "center";
    ctx.fillText(time.format(at), x(at), height - 9);
  }
  const curve = new Path2D();
  for (const row of plot.readings) curve.lineTo(x(row[0]), y(readingValue(row, plot.unit)));
  const first = plot.readings[0],
    last = plot.readings.at(-1);
  if (!first || !last) return;
  const area = new Path2D(curve);
  area.lineTo(x(last[0]), bottom);
  area.lineTo(x(first[0]), bottom);
  area.closePath();
  const stroke = getComputedStyle(canvas).color;
  const shade = ctx.createLinearGradient(0, top, 0, bottom);
  shade.addColorStop(0, stroke);
  shade.addColorStop(1, "transparent");
  ctx.fillStyle = shade;
  ctx.globalAlpha = 0.23;
  ctx.fill(area);
  ctx.globalAlpha = 1;
  ctx.strokeStyle = stroke;
  ctx.lineWidth = 2;
  ctx.lineJoin = "round";
  ctx.stroke(curve);

  for (const [at, kind] of plot.markers) {
    ctx.save();
    ctx.translate(x(at), top);
    ctx.fillStyle = colors.foregroundMuted;
    ctx.strokeStyle = kind === "handoff" ? colors.foregroundMuted : colors.statusWarning;
    ctx.lineWidth = 1.25;
    ctx.setLineDash([3, 3]);
    line(0, 7, 0, bottom - top);
    ctx.setLineDash([]);
    if (kind === "compaction") {
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(0, 0, 3.5, 0, 2 * Math.PI);
      ctx.stroke();
    } else {
      ctx.rotate(Math.PI / 4);
      ctx.fillRect(-3.2, -3.2, 6.4, 6.4);
    }
    ctx.restore();
  }

  const cursor =
    selected === undefined
      ? (plot.current ?? (plot.readings.length === 1 ? first : undefined))
      : plot.readings[selected];
  if (!cursor) return;
  const px = x(cursor[0]);
  if (selected !== undefined) {
    ctx.lineWidth = 1;
    ctx.strokeStyle = colors.foregroundMuted;
    line(px, top, px, bottom);
  }
  ctx.fillStyle = stroke;
  ctx.beginPath();
  ctx.arc(px, y(readingValue(cursor, plot.unit)), 4, 0, 2 * Math.PI);
  ctx.fill();
  return px;
}
