// Logboek voorspelling tegen meting. Draait elke dag op GitHub (zie .github/workflows/logboek.yml).
// Meting: KNMI uurwaarden. Voorspelling: Open-Meteo Previous Runs (wat het model 0, 1, 2 en 4 dagen vooruit zei).
import fs from "node:fs";
import { analyse } from "./analyse.mjs";

const DIR = process.env.LOG_DIR || "data", START = process.env.LOG_START || "2024-01-01";
export const STATIONS = [
  { id: 225, name: "IJmuiden", lat: 52.463, lon: 4.555, spots: ["Wijk aan Zee"] },
  { id: 330, name: "Hoek van Holland", lat: 51.992, lon: 4.122, spots: ["Scheveningen", "Hoek van Holland"] },
  { id: 312, name: "Oosterschelde (zee voor Ouddorp)", lat: 51.768, lon: 3.622, spots: ["Ouddorp"] },
];
export const MODELS = [["KNMI", "knmi_seamless"], ["ECMWF", "ecmwf_ifs"], ["ICON", "icon_seamless"], ["DMI", "dmi_harmonie_arome_europe"], ["GFS", "gfs_seamless"]];
export const LEADS = [0, 1, 2, 4];
export const COLS = ["t", "ws", "wd", "gust", "temp", "sst", "rain",
  ...MODELS.flatMap(([m]) => LEADS.flatMap(l => [`${m}_ws${l}`, `${m}_wd${l}`]).concat(`${m}_gust`))];

const sleep = ms => new Promise(r => setTimeout(r, ms));
const day = d => d.toISOString().slice(0, 10);
const errors = [];
async function get(url, opt) {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(url, { ...opt, signal: AbortSignal.timeout(45000) });
      const txt = await r.text();
      if (r.ok) return JSON.parse(txt);
      const err = new Error(r.status + " " + txt.slice(0, 160));
      err.stop = r.status === 400 || /Daily API request limit/.test(txt);
      throw err;
    } catch (e) {
      if (e.stop || i >= 2) throw e;
      // Grens per minuut: ruim een minuut wachten. Anders kort.
      await sleep(process.env.LOG_WAIT != null ? +process.env.LOG_WAIT : /Minutely/i.test(e.message) ? 65000 : 8000 * (i + 1));
    }
  }
}

// KNMI: uur 14 is het vak 13.00 tot 14.00 UT. Wind in 0,1 m/s. Richting 990 = veranderlijk, 0 = windstil.
async function obs(st, from, to) {
  const c = s => s.replaceAll("-", "");
  const rows = await get("https://www.daggegevens.knmi.nl/klimatologie/uurgegevens", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: `stns=${st.id}&vars=FH:DD:FX&start=${c(from)}01&end=${c(to)}24&fmt=json` });
  const out = new Map();
  for (const r of rows) {
    if (r.FH == null) continue;
    const t = new Date(Date.parse(r.date) + r.hour * 3600000).toISOString().slice(0, 13);
    out.set(t, { ws: r.FH / 10, wd: r.DD >= 1 && r.DD <= 360 ? r.DD : null, gust: r.FX == null ? null : r.FX / 10 });
  }
  return out;
}
const om = (base, st, from, to, extra) => `${base}?latitude=${st.lat}&longitude=${st.lon}&start_date=${from}&end_date=${to}&${extra}`;
async function forecast(st, id, from, to) {
  const vars = LEADS.flatMap(l => { const s = l ? `_previous_day${l}` : ""; return [`wind_speed_10m${s}`, `wind_direction_10m${s}`]; })
    .concat("wind_gusts_10m_previous_day1", "temperature_2m", "precipitation");
  const j = await get(om("https://previous-runs-api.open-meteo.com/v1/forecast", st, from, to,
    `hourly=${vars.join(",")}&models=${id}&wind_speed_unit=ms&cell_selection=sea`));
  return j.hourly;
}
const sea = async (st, from, to) => (await get(om("https://marine-api.open-meteo.com/v1/marine", st, from, to, "hourly=sea_surface_temperature&cell_selection=sea"))).hourly;

const file = (st, month) => `${DIR}/log/${st.id}/${month}.csv`;
function readMonth(st, month) {
  const m = new Map();
  if (!fs.existsSync(file(st, month))) return m;
  const [head, ...lines] = fs.readFileSync(file(st, month), "utf8").trim().split("\n");
  const cols = head.split(",");
  for (const l of lines) { const v = l.split(","), o = {}; cols.forEach((c, i) => { if (v[i] !== "") o[c] = c === "t" ? v[i] : +v[i]; }); m.set(o.t, o); }
  return m;
}
function writeMonth(st, month, m) {
  fs.mkdirSync(`${DIR}/log/${st.id}`, { recursive: true });
  const rows = [...m.values()].sort((a, b) => a.t < b.t ? -1 : 1);
  fs.writeFileSync(file(st, month), [COLS.join(","), ...rows.map(r => COLS.map(c => r[c] ?? "").join(","))].join("\n") + "\n");
}
function months(from, to) {
  const out = [];
  for (let d = new Date(from.slice(0, 7) + "-01T00:00:00Z"); day(d) <= to; d.setUTCMonth(d.getUTCMonth() + 1)) {
    const end = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0));
    out.push({ month: day(d).slice(0, 7), from: day(d), to: day(end) < to ? day(end) : to, full: day(end) <= to });
  }
  return out;
}

async function main() {
  const now = new Date(process.env.LOG_NOW || Date.now()), yesterday = day(new Date(now - 86400000));
  const statusFile = `${DIR}/status.json`;
  const status = fs.existsSync(statusFile) ? JSON.parse(fs.readFileSync(statusFile, "utf8")) : { done: {} };
  const deadline = Date.now() + +(process.env.LOG_MINUTES ?? 18) * 60000;
  let limited = false;
  // Een bron die 3 keer achter elkaar faalt, slaan we deze ronde over. De volgende ronde probeert het opnieuw.
  const fails = {}, secs = {};
  // Nieuwste maanden eerst, zodat de laatste weken er altijd in staan.
  for (const mo of months(START, yesterday).reverse()) {
    for (const st of STATIONS) {
      if (Date.now() > deadline) break;
      const key = `${st.id}:${mo.month}`;
      // Een afgesloten maand die compleet is, halen we niet opnieuw op (wel tot 10 dagen na het einde).
      if (status.done[key] && now - Date.parse(mo.to) > 10 * 86400000) continue;
      const m = readMonth(st, mo.month);
      const row = t => { if (!m.has(t)) m.set(t, { t }); return m.get(t); };
      let ok = true;
      const part = async (what, fn) => {
        if ((limited && what !== "meting") || fails[what] >= 3 || Date.now() > deadline) { ok = false; return; }
        const t0 = Date.now();
        try { await fn(); fails[what] = 0; } catch (e) {
          ok = false; fails[what] = (fails[what] || 0) + 1; errors.push(`${key} ${what}: ${e.message}`.slice(0, 220));
          if (/Daily API request limit/.test(e.message)) limited = true;
        }
        secs[what] = +((secs[what] || 0) + (Date.now() - t0) / 1000).toFixed(1);
      };
      await part("meting", async () => {
        const o = await obs(st, mo.from, mo.to);
        for (const [t, v] of o) if (t.slice(0, 7) === mo.month) Object.assign(row(t), v);
      });
      for (const [name, id] of MODELS) await part(name, async () => {
        const h = await forecast(st, id, mo.from, mo.to);
        h.time.forEach((iso, i) => {
          const r = m.get(iso.slice(0, 13));
          if (!r) return;
          for (const l of LEADS) {
            const s = l ? `_previous_day${l}` : "";
            r[`${name}_ws${l}`] = h[`wind_speed_10m${s}`]?.[i] ?? r[`${name}_ws${l}`];
            r[`${name}_wd${l}`] = h[`wind_direction_10m${s}`]?.[i] ?? r[`${name}_wd${l}`];
          }
          r[`${name}_gust`] = h.wind_gusts_10m_previous_day1?.[i] ?? r[`${name}_gust`];
          // Temperatuur en regen: uit het eerste model dat ze heeft (KNMI).
          r.temp ??= h.temperature_2m?.[i] ?? undefined;
          r.rain ??= h.precipitation?.[i] ?? undefined;
        });
        await sleep(+(process.env.LOG_PAUSE ?? 700));
      });
      await part("zeewater", async () => {
        const h = await sea(st, mo.from, mo.to);
        h.time.forEach((iso, i) => { const r = m.get(iso.slice(0, 13)); if (r && h.sea_surface_temperature[i] != null) r.sst = h.sea_surface_temperature[i]; });
      });
      if (m.size) writeMonth(st, mo.month, m);
      if (ok && mo.full) status.done[key] = true;
    }
  }
  const all = {};
  for (const st of STATIONS) {
    all[st.id] = months(START, yesterday).flatMap(mo => [...readMonth(st, mo.month).values()]).sort((a, b) => a.t < b.t ? -1 : 1);
  }
  const result = analyse(all, STATIONS, MODELS.map(m => m[0]), LEADS);
  result.updated = now.toISOString();
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(`${DIR}/analyse.json`, JSON.stringify(result));
  status.run = now.toISOString();
  status.limited = limited;
  status.seconds = secs;
  status.hours = Object.fromEntries(Object.entries(all).map(([k, v]) => [k, v.length]));
  status.errors = errors.slice(0, 40);
  status.errorCount = errors.length;
  fs.writeFileSync(statusFile, JSON.stringify(status, null, 1));
  console.log(JSON.stringify({ hours: status.hours, errors: status.errors, limited }));
}
await main();
