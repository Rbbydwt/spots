// Zoekt patronen in meting tegen voorspelling.
// Factor = gemeten gedeeld door voorspeld. 1,10 = in werkelijkheid 10% harder dan voorspeld.
// Alleen uren waarin het model minstens 4 m/s (8 knopen) gaf; daaronder is het voor surfen niet belangrijk.
const MINFC = 4;
export const GROUPS = {
  richting: ["N", "NO", "O", "ZO", "Z", "ZW", "W", "NW"],
  windkracht: ["8 tot 14 knopen", "14 tot 21 knopen", "21 tot 29 knopen", "boven 29 knopen"],
  luchttemperatuur: ["onder 5°", "5 tot 10°", "10 tot 15°", "boven 15°"],
  "lucht tegen zeewater": ["lucht veel kouder dan zee", "lucht iets kouder dan zee", "ongeveer gelijk", "lucht warmer dan zee"],
  seizoen: ["winter", "lente", "zomer", "herfst"],
  "tijd van de dag": ["nacht", "ochtend", "middag", "avond"],
  regen: ["droog", "regen"],
};
const hourNL = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Amsterdam", hour: "2-digit", hourCycle: "h23" });
export function keys(r, wd, fc) {
  const month = +r.t.slice(5, 7), h = +hourNL.format(new Date(r.t + ":00:00Z"));
  const d = r.temp != null && r.sst != null ? r.temp - r.sst : null;
  return {
    richting: wd == null ? null : Math.round(wd / 45) % 8,
    windkracht: fc < 7 ? 0 : fc < 10.8 ? 1 : fc < 15 ? 2 : 3,
    luchttemperatuur: r.temp == null ? null : r.temp < 5 ? 0 : r.temp < 10 ? 1 : r.temp < 15 ? 2 : 3,
    "lucht tegen zeewater": d == null ? null : d < -4 ? 0 : d < -1 ? 1 : d <= 1 ? 2 : 3,
    seizoen: month === 12 || month < 3 ? 0 : month < 6 ? 1 : month < 9 ? 2 : 3,
    "tijd van de dag": h < 6 ? 0 : h < 12 ? 1 : h < 18 ? 2 : 3,
    regen: r.rain == null ? null : r.rain > 0.1 ? 1 : 0,
  };
}
const round = (v, n = 3) => v == null || !isFinite(v) ? null : +v.toFixed(n);
function stats(list) {
  let o = 0, f = 0, err = 0, dir = 0, ds = 0, dc = 0;
  for (const p of list) {
    o += p.obs; f += p.fc; err += Math.abs(p.fc - p.obs);
    if (p.wdo != null && p.wdf != null) { const a = (p.wdo - p.wdf) * Math.PI / 180; ds += Math.sin(a); dc += Math.cos(a); dir++; }
  }
  const n = list.length;
  return n ? { n, factor: round(o / f), miss: round(err / n, 2), dirShift: dir ? round(Math.atan2(ds, dc) * 180 / Math.PI, 0) : null } : { n: 0 };
}
const pairs = (rows, m, lead) => rows.flatMap(r => {
  const fc = r[`${m}_ws${lead}`], wdf = r[`${m}_wd${lead}`];
  return r.ws != null && fc != null && fc >= MINFC ? [{ r, obs: r.ws, fc, wdo: r.wd, wdf, k: keys(r, wdf, fc) }] : [];
});

// Werkt een correctie ook op gegevens die hij nog niet gezien heeft?
// Leren op de oudste 70%, toetsen op de nieuwste 30%.
export function holdout(list) {
  if (list.length < 600) return null;
  const cut = Math.floor(list.length * 0.7), train = list.slice(0, cut), test = list.slice(cut);
  const table = keyOf => {
    const t = new Map();
    for (const p of train) { const k = keyOf(p); if (k == null) continue; const c = t.get(k) || [0, 0, 0]; c[0] += p.obs; c[1] += p.fc; c[2]++; t.set(k, c); }
    return t;
  };
  const base = stats(train).factor;
  const factorBy = keyOf => { const t = table(keyOf); return p => { const c = t.get(keyOf(p)); if (!c) return base; const w = c[2] / (c[2] + 100); return w * (c[0] / c[1]) + (1 - w) * base; }; };
  const miss = f => round(test.reduce((s, p) => s + Math.abs(p.fc * f(p) - p.obs), 0) / test.length, 3);
  return {
    hours: test.length,
    geen: miss(() => 1),
    vast: miss(() => base),
    richting: miss(factorBy(p => p.k.richting)),
    richtingEnLucht: miss(factorBy(p => p.k.richting == null || p.k["lucht tegen zeewater"] == null ? null : p.k.richting * 10 + p.k["lucht tegen zeewater"])),
  };
}

export function analyse(all, stations, models, leads) {
  const out = { stations: [] };
  for (const st of stations) {
    const rows = all[st.id] || [];
    const s = { id: st.id, name: st.name, spots: st.spots, from: rows[0]?.t.slice(0, 10) ?? null, to: rows.at(-1)?.t.slice(0, 10) ?? null, models: {} };
    for (const m of models) {
      const lead = {};
      for (const l of leads) lead[l] = stats(pairs(rows, m, l));
      const list = pairs(rows, m, 1);
      const total = lead[1];
      const groups = {}, patterns = [];
      const half = Math.floor(list.length / 2);
      list.forEach((p, i) => { p.old = i < half; });
      const t1 = stats(list.slice(0, half)).factor, t2 = stats(list.slice(half)).factor;
      for (const [g, names] of Object.entries(GROUPS)) {
        groups[g] = names.map((name, i) => {
          const sel = list.filter(p => p.k[g] === i), x = { name, ...stats(sel) };
          // Een patroon telt pas bij genoeg uren, minstens 7% verschil met het gemiddelde van dit model,
          // en hetzelfde beeld in de oudste en de nieuwste helft van de gegevens.
          if (x.n >= 150 && total.factor) {
            const diff = x.factor / total.factor - 1;
            const a = stats(sel.filter(p => p.old)), b = stats(sel.filter(p => !p.old));
            const same = a.n >= 50 && b.n >= 50 && Math.sign(a.factor / t1 - 1) === Math.sign(diff) && Math.sign(b.factor / t2 - 1) === Math.sign(diff);
            if (Math.abs(diff) >= 0.07 && same) patterns.push({ group: g, name, factor: x.factor, diff: round(diff), n: x.n });
          }
          return x;
        });
      }
      patterns.sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff));
      const gp = rows.filter(r => r.gust != null && r[`${m}_gust`] != null && r[`${m}_ws1`] >= MINFC);
      s.models[m] = { lead, groups, patterns, test: holdout(list), gustFactor: gp.length ? round(gp.reduce((a, r) => a + r.gust, 0) / gp.reduce((a, r) => a + r[`${m}_gust`], 0)) : null };
    }
    out.stations.push(s);
  }
  return out;
}
