// src/core/time-window.ts
var HH_MM = /^(\d{1,2}):(\d{2})$/;
function parseHhMm(text) {
  const m = HH_MM.exec(String(text).trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!Number.isFinite(h) || !Number.isFinite(min) || h > 23 || min > 59) return null;
  return h * 60 + min;
}
function minutesOfDay(now) {
  return now.getHours() * 60 + now.getMinutes();
}
function inHhMmWindow(start, end, mins) {
  const s = parseHhMm(start);
  const e = parseHhMm(end);
  if (s === null || e === null) return false;
  if (s === e) return false;
  return s > e ? mins >= s || mins < e : mins >= s && mins < e;
}
function localDayKey(d = /* @__PURE__ */ new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export {
  minutesOfDay,
  inHhMmWindow,
  localDayKey
};
//# sourceMappingURL=chunk-BKUJVA3L.js.map