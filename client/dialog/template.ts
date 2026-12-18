import { script } from "./script.generated.ts";

// All live values, including theme colors, arrive as messages after the page is ready.
// Wait for load so Paseo's bootstrap can signal the host before the chart starts sending messages.
export const dialogHtml = `
<style>
*{box-sizing:border-box}
[hidden]{display:none!important}
:root{background:var(--surface0);overflow:hidden}
body{margin:0;background:transparent;color:var(--foreground);font:14px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
main{visibility:hidden;padding:1px 1px 0}
#problem,#operation{padding:10px 12px;border-radius:9px;margin:0 0 16px;background:var(--surface2)}
#problem{border-left:3px solid var(--statusWarning)}
.kicker,.summary,.key,summary{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.kicker{justify-content:space-between;font-weight:600}
#pressure{display:flex;align-items:center;gap:6px;color:var(--foreground);font-size:13px;font-weight:500}
#pressure::before{content:"";width:8px;height:8px;background:var(--level);border-radius:50%}
.summary{gap:4px 12px;margin:6px 0 0;align-items:baseline;color:var(--foregroundMuted)}
#amount{font-size:32px;line-height:1.2;letter-spacing:-.8px;font-weight:650;color:var(--foreground)}
#message{font-size:14px;margin-top:8px}
#chart{position:relative;margin:10px 0 0;touch-action:pan-y;cursor:crosshair;border-radius:5px}
canvas{display:block;width:100%;height:166px;color:var(--accent);color:color-mix(in srgb,var(--accent) 70%,var(--foreground))}
#tooltip{position:absolute;top:3px;pointer-events:none;background:var(--surface2);border:1px solid var(--border);border-radius:8px;color:var(--foreground);padding:7px 10px;box-shadow:0 2px 6px #0001;font-size:12px;max-width:90%;width:max-content}
#stamp{color:var(--foregroundMuted)}
.key{margin:4px 0 0;gap:6px 18px;font-size:12px;color:var(--foregroundMuted)}
.key span{display:inline-flex;align-items:center;gap:6px}
.key i{display:inline-block;width:8px;height:8px;box-sizing:border-box}
#compactKey i{border-radius:50%;border:2px solid var(--statusWarning)}
#handoffKey i{transform:rotate(45deg);background:var(--foregroundMuted);width:7px;height:7px}
table{width:100%;border-spacing:0;border-collapse:collapse;font-size:14px;margin-top:20px;line-height:1.35}
th,td{text-align:right;font-size:inherit;padding:9px 0 9px 6px}
th:first-child{text-align:left;padding-left:0}
thead th{font-weight:500;color:var(--foregroundMuted);font-size:12px}
thead th:first-child{color:var(--foreground);font-weight:600;font-size:14px}
tbody th{font-weight:400}
td{font-weight:550}
tr{border-bottom:1px solid var(--border)}
details,aside{color:var(--foregroundMuted);font-size:13px}
aside{margin-top:12px}
summary{cursor:pointer;list-style:none;padding:14px 0 3px;gap:7px;min-height:38px;user-select:none}
summary::-webkit-details-marker{display:none}
summary::before{content:"";border:solid currentColor;border-width:0 1.5px 1.5px 0;width:6px;height:6px;transform:rotate(-45deg);margin:0 3px}
details[open] summary::before{transform:rotate(45deg) translateY(-2px)}
summary:hover,summary:focus-visible{color:var(--foreground)}
:focus-visible{outline:2px solid var(--accent);outline-offset:-1px}
p{margin:7px 0 0;line-height:1.5}
@media(max-width:350px){.summary{gap:3px 9px}#amount{font-size:28px}#tokens{font-size:13px}canvas{height:150px}thead th:not(:first-child){max-width:76px}}
</style>
<main id="panel">
  <div id="problem" role="alert" hidden></div>
  <div id="operation" role="status" hidden></div>
  <div class="kicker"><span id="heading">Context used</span><span id="pressure" hidden></span></div>
  <div class="summary"><strong id="amount"></strong><span id="tokens"></span></div>
  <div id="message" role="status">Loading readings…</div>
  <div id="chart" role="slider" aria-label="Session context history" aria-valuemin="1" tabindex="0" hidden>
    <canvas id="canvas" aria-hidden="true"></canvas>
    <div id="tooltip" hidden><div id="stamp"></div><div id="detail"></div></div>
  </div>
  <div class="key" id="legend" hidden>
    <span id="compactKey"><i></i>Compaction</span>
    <span id="handoffKey"><i></i>Handoff</span>
  </div>
  <aside id="warning" role="status" hidden></aside>
  <table id="counts" aria-label="Session activity">
    <thead><tr><th scope="col">Activity</th><th scope="col">Since input</th><th scope="col">Session</th></tr></thead>
    <tbody>
      <tr><th scope="row">Turns</th><td id="recentSteps"></td><td id="totalSteps"></td></tr>
      <tr><th scope="row">Compactions</th><td id="recentCompactions"></td><td id="totalCompactions"></td></tr>
      <tr><th scope="row">Handoffs</th><td id="recentHandoffs"></td><td id="totalHandoffs"></td></tr>
    </tbody>
  </table>
  <details>
    <summary>How to read these numbers</summary>
    <p>Pressure uses the estimated auto-compaction limit or the context window, whichever comes first. Token thresholds and the space reserved for a handoff can raise pressure earlier.</p>
    <p>Each turn is one model response and the actions it requests. “Since input” starts with the latest message from you or a parent agent that began a turn. Session totals include earlier agents in the handoff chain.</p>
    <p id="inspect">Hover, tap or use the arrow keys to inspect a reading. The chart begins with the first recorded data. Session totals can include earlier activity.</p>
  </details>
</main>
<script>window.addEventListener("load",()=>{${script}},{once:true});</script>`;
