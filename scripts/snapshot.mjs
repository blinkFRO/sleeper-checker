// Takes a snapshot of every Sleeper league you commission and compares it to the last one.
// Node 20+, no dependencies.
import fs from 'node:fs/promises';

const API = 'https://api.sleeper.app/v1';
const DATA = 'data/snapshot.json';
const CACHE = '.cache';
const DAY = 24 * 3600e3;
const now = Date.now();

const cfg = JSON.parse(await fs.readFile('config.json', 'utf8'));
const readJson = async (p, d) => { try { return JSON.parse(await fs.readFile(p, 'utf8')); } catch { return d; } };

async function get(path) {
  const r = await fetch(API + path);
  if (!r.ok) throw new Error(`${r.status} ${path}`);
  return r.json();
}

// Sleeper asks apps to download the full player list at most once a day.
async function loadPlayers(sport) {
  const file = `${CACHE}/players-${sport}.json`;
  let cached = await readJson(file, null);
  if (!cached || cached.v !== 3 || now - cached.fetchedAt > DAY) {
    try {
      const all = await get(`/players/${sport}`);
      const slim = {};
      for (const [id, p] of Object.entries(all)) {
        const name = p.full_name || [p.first_name, p.last_name].filter(Boolean).join(' ') || id;
        slim[id] = [name, p.position || '', p.team || '', p.injury_status || '', p.fantasy_positions || []];
      }
      cached = { v: 3, fetchedAt: now, players: slim };
      await fs.mkdir(CACHE, { recursive: true });
      await fs.writeFile(file, JSON.stringify(cached));
    } catch (e) {
      console.warn(`Player list for ${sport} failed: ${e.message}`);
      cached = cached || { players: {} };
    }
  }
  return cached.players;
}

const SEVERE = new Set(['Out', 'IR', 'PUP', 'Sus', 'Doubtful', 'COV', 'NA', 'DNR']);

// Bye weeks come from Sleeper's unofficial schedule endpoint. If it fails, bye flags are skipped.
async function loadByes(season, week) {
  try {
    const r = await fetch(`https://api.sleeper.com/schedule/nfl/regular/${season}`);
    if (!r.ok) return null;
    const games = await r.json();
    const all = new Set(), playing = new Set();
    for (const g of games) {
      all.add(g.home); all.add(g.away);
      if (Number(g.week) === week) { playing.add(g.home); playing.add(g.away); }
    }
    return playing.size ? { all, playing } : null;
  } catch { return null; }
}

async function loadTrending(sport) {
  const out = {};
  for (const kind of ['add', 'drop']) {
    try {
      const list = await get(`/players/${sport}/trending/${kind}?lookback_hours=24&limit=15`);
      out[kind] = list.map(x => ({ id: x.player_id, count: x.count }));
    } catch { out[kind] = []; }
  }
  return out;
}

// Counts one action per trade (for each team), per add, and per standalone drop.
// A drop made together with an add is one transaction, so it counts once. A separate drop
// within 10 minutes of an add-only move by the same team is merged into that add.
function tally(done) {
  const out = {}, ao = {}, pd = {};
  const row = rid => (out[rid] ||= [0, 0, 0]); // trades, adds, drops
  for (const t of done) {
    const ids = t.roster_ids || [];
    if (t.type === 'trade') { ids.forEach(r => row(r)[0]++); continue; }
    if (t.type === 'commissioner' || ids[0] == null) continue;
    const rid = ids[0];
    const hasAdd = t.adds && Object.keys(t.adds).length, hasDrop = t.drops && Object.keys(t.drops).length;
    if (hasAdd) { row(rid)[1]++; if (!hasDrop) (ao[rid] ||= []).push(t.created); }
    else if (hasDrop) (pd[rid] ||= []).push(t.created);
  }
  for (const [rid, times] of Object.entries(pd)) {
    const pool = [...(ao[rid] || [])];
    for (const d of times) {
      const i = pool.findIndex(a => Math.abs(a - d) <= 10 * 60e3);
      if (i >= 0) pool.splice(i, 1); else row(rid)[2]++;
    }
  }
  return out;
}

// ---- True Max PF (basketball): best possible lineup from the whole roster each week ----
const NBA_SLOTS = ['G', 'G', 'G', 'F', 'F', 'F', 'C', 'UTIL', 'UTIL', 'UTIL'];
const fits = (slot, pos) => slot === 'UTIL' || (pos || []).some(x => slot === 'G' ? x === 'PG' || x === 'SG' : slot === 'F' ? x === 'SF' || x === 'PF' : x === 'C');
// Hungarian algorithm (minimise cost), rows <= cols. Returns p where p[col] = row (1-based).
function assign(cost) {
  const n = cost.length, m = cost[0].length, INF = 1e18;
  const u = Array(n + 1).fill(0), v = Array(m + 1).fill(0), p = Array(m + 1).fill(0), way = Array(m + 1).fill(0);
  for (let i = 1; i <= n; i++) {
    p[0] = i; let j0 = 0;
    const minv = Array(m + 1).fill(INF), used = Array(m + 1).fill(false);
    do {
      used[j0] = true;
      const i0 = p[j0]; let delta = INF, j1 = 0;
      for (let j = 1; j <= m; j++) if (!used[j]) {
        const cur = cost[i0 - 1][j - 1] - u[i0] - v[j];
        if (cur < minv[j]) { minv[j] = cur; way[j] = j0; }
        if (minv[j] < delta) { delta = minv[j]; j1 = j; }
      }
      for (let j = 0; j <= m; j++) { if (used[j]) { u[p[j]] += delta; v[j] -= delta; } else minv[j] -= delta; }
      j0 = j1;
    } while (p[j0] !== 0);
    do { const j1 = way[j0]; p[j0] = p[j1]; j0 = j1; } while (j0);
  }
  return p;
}
function bestLineup(pool) { // pool: [[points, fantasyPositions]] -> { tot, used: Set of pool indexes }
  const BIG = 1e6, cols = pool.slice();
  while (cols.length < NBA_SLOTS.length) cols.push([0, []]); // empty slots score zero
  const cost = NBA_SLOTS.map(sl => cols.map(([pts, pos]) => fits(sl, pos) ? -Math.max(pts, 0) : BIG));
  const p = assign(cost);
  let tot = 0; const used = new Set();
  for (let j = 1; j <= cols.length; j++) if (p[j] && cost[p[j] - 1][j - 1] < BIG) { tot -= cost[p[j] - 1][j - 1]; if (j <= pool.length) used.add(j - 1); }
  return { tot, used };
}

// ---- Game-by-game stats (basketball): every game counts toward a player's season total ----
// Sleeper's matchup data only credits one game per player per week in lock-in leagues, so totals come from raw stats instead.
// Tries a couple of Sleeper stats URLs; whatever it learns about their shape is written to data/stats-debug-<league>.json.
const STAT_URLS = (season, w) => [
  `https://api.sleeper.com/stats/nba/${season}/${w}?season_type=regular`,
  `https://api.sleeper.app/v1/stats/nba/regular/${season}/${w}`,
];
async function loadWeekStats(season, w, scoring, dbg) {
  for (const url of STAT_URLS(season, w)) {
    try {
      const r = await fetch(url);
      if (!r.ok) { dbg.push({ url, status: r.status }); continue; }
      const j = await r.json();
      const rows = Array.isArray(j) ? j : Object.entries(j || {}).map(([pid, v]) => ({ player_id: v?.player_id ?? pid, ...(v || {}) }));
      const out = {};
      for (const row of rows) {
        const pid = String(row.player_id ?? row.id ?? '');
        const st = row.stats || row;
        if (!pid) continue;
        let pts = 0;
        for (const [k, mult] of Object.entries(scoring)) pts += (Number(st[k]) || 0) * mult;
        if (pts) out[pid] = (out[pid] || 0) + pts;
      }
      for (const k of Object.keys(out)) out[k] = Math.round(out[k] * 100) / 100;
      if (!dbg.some(d => d.sample)) dbg.push({ url, shape: Array.isArray(j) ? 'array' : 'object', rows: rows.length, sample: JSON.stringify(rows[0] ?? null).slice(0, 700) });
      if (Object.keys(out).length) return out;
      dbg.push({ url, note: `week ${w}: no scoring-setting keys matched` });
    } catch (e) { dbg.push({ url, error: e.message }); }
  }
  return null;
}

const prev = await readJson(DATA, { leagues: [] });
const prevLeagues = new Map(prev.leagues.map(l => [l.id, l]));

const user = await get(`/user/${cfg.username}`);
if (!user || !user.user_id) throw new Error(`Sleeper user "${cfg.username}" not found`);

const leaguesOut = [];
const trending = {};

for (const sport of cfg.sports) {
  let state, leagues, players;
  try {
    state = await get(`/state/${sport}`);
    const season = state.league_season || state.season;
    leagues = (await get(`/user/${user.user_id}/leagues/${sport}/${season}`)) || [];
    players = await loadPlayers(sport);
    state.seasonUsed = season;
  } catch (e) {
    console.warn(`Skipping ${sport}: ${e.message}`);
    for (const l of prev.leagues) if (l.sport === sport) leaguesOut.push(l);
    if (prev.trending?.[sport]) trending[sport] = prev.trending[sport];
    continue;
  }
  const week = Math.max(1, Number(state.week) || 1);
  const byes = sport === 'nfl' && state.season_type === 'regular' ? await loadByes(state.seasonUsed, week) : null;
  const tr = await loadTrending(sport);
  const trPlayers = {};
  [...tr.add, ...tr.drop].forEach(x => { trPlayers[x.id] = players[x.id] || [x.id, '', '', '']; });
  trending[sport] = { add: tr.add, drop: tr.drop, players: trPlayers };

  for (const lg of leagues) {
    const old = prevLeagues.get(lg.league_id);
    const lw = week;
    if ((cfg.excludeLeagues || []).some(n => lg.name.toLowerCase().includes(n.toLowerCase()))) continue;
    try {
      const users = await get(`/league/${lg.league_id}/users`);
      const me = users.find(u => u.user_id === user.user_id);
      const commish = !!(me && me.is_owner);
      if (cfg.commissionerOnly && !commish) continue;
      const rosters = await get(`/league/${lg.league_id}/rosters`);
      const userMap = new Map(users.map(u => [u.user_id, u]));
      const oldOwners = new Map((old?.owners || []).map(o => [o.rosterId, o]));

      const slots = (lg.roster_positions || []).filter(p => !['BN', 'IR', 'TAXI'].includes(p));
      // Chopped leagues: teams with a completely empty lineup are treated as eliminated.
      const chopped = (cfg.choppedLeagues || ['chop', 'heads']).some(n => lg.name.toLowerCase().includes(n.toLowerCase()));
      const owners = rosters.map(r => {
        const u = userMap.get(r.owner_id);
        const raw = r.starters || [];
        const starters = raw.filter(s => s && s !== '0');
        const issues = [];
        raw.forEach((pid, i) => {
          const slot = slots[i] || 'Slot';
          if (!pid || pid === '0') { issues.push({ k: 'empty', slot }); return; }
          const p = players[pid] || [];
          if (byes && p[2] && byes.all.has(p[2]) && !byes.playing.has(p[2])) issues.push({ k: 'bye', slot, pid });
          else if (SEVERE.has(p[3])) issues.push({ k: 'out', slot, pid });
          else if (p[3] === 'Questionable') issues.push({ k: 'q', slot, pid });
        });
        const o = oldOwners.get(r.roster_id);
        const eliminated = chopped && raw.length > 0 && raw.every(p => !p || p === '0');
        const rec = {
          rosterId: r.roster_id,
          wins: r.settings?.wins || 0,
          losses: r.settings?.losses || 0,
          eliminated,
          name: u?.display_name || 'Unassigned',
          team: u?.metadata?.team_name || '',
          starters,
          raw,
          issues: eliminated ? [] : issues,
          trackingSince: o?.trackingSince || now,
          lastChange: o?.lastChange || null,
          history: o?.history || [],
        };
        // Compare slot by slot (needs the raw lineup saved by this version; older records just save it).
        if (o && o.raw && JSON.stringify(o.raw) !== JSON.stringify(raw)) {
          const before = o.raw.filter(x => x && x !== '0');
          const added = starters.filter(x => !before.includes(x));
          const removed = before.filter(x => !starters.includes(x));
          const moves = [];
          raw.forEach((pid, i) => {
            const was = o.raw[i] || '0', is = pid || '0';
            if (was !== is) moves.push({ s: slots[i] || 'Slot', from: was, to: is });
          });
          rec.lastChange = now;
          rec.history = [{ at: now, added, removed, moves }, ...rec.history].slice(0, 10);
        }
        return rec;
      });

      // Transactions and activity tallies. The first run of a season reads every week so far;
      // later runs re-read only the last few weeks and keep older weeks as they were.
      const backfill = !old?.activity || old.activity.season !== state.seasonUsed || old.activity.v !== 3;
      const txMap = new Map((old?.transactions || []).map(t => [t.id, t]));
      const actWeeks = backfill ? {} : { ...old.activity.weeks };
      // Last add / drop / trade per team, kept across runs so old moves aren't forgotten.
      const lastOf = {};
      (old?.owners || []).forEach(o => { lastOf[o.rosterId] = { add: o.lastAdd || 0, drop: o.lastDrop || 0, trade: o.lastTrade || 0 }; });
      const bump = (rid, k, ts) => { const x = (lastOf[rid] ||= { add: 0, drop: 0, trade: 0 }); x[k] = Math.max(x[k], ts); };
      for (let round = backfill ? 0 : Math.max(0, lw - 3); round <= lw; round++) {
        let list = [];
        try { list = (await get(`/league/${lg.league_id}/transactions/${round}`)) || []; }
        catch (e) { if (round > 0) console.warn(`Transactions ${lg.name} round ${round}: ${e.message}`); }
        const done = list.filter(t => t.status === 'complete');
        for (const t of done) {
          txMap.set(t.transaction_id, {
            id: t.transaction_id,
            type: t.type,
            created: t.created,
            w: round,
            rosterIds: t.roster_ids || [],
            adds: t.adds || {},
            drops: t.drops || {},
            picks: (t.draft_picks || []).map(p => ({ season: p.season, round: p.round, orig: p.roster_id, to: p.owner_id })),
          });
        }
        actWeeks[round] = tally(done);
        for (const t of done) {
          const ids = t.roster_ids || [];
          if (t.type === 'trade') ids.forEach(r => bump(r, 'trade', t.created));
          else if (t.type !== 'commissioner' && ids[0] != null) {
            if (t.adds && Object.keys(t.adds).length) bump(ids[0], 'add', t.created);
            if (t.drops && Object.keys(t.drops).length) bump(ids[0], 'drop', t.created);
          }
        }
      }
      owners.forEach(o => {
        const x = lastOf[o.rosterId] || {};
        o.lastAdd = x.add || null; o.lastDrop = x.drop || null; o.lastTrade = x.trade || null;
      });
      const transactions = [...txMap.values()]
        .filter(t => now - t.created < 90 * DAY)
        .sort((a, b) => b.created - a.created)
        .slice(0, 300);

      // Scoreboard: every week so far on the first run, then the last four weeks each run (catches late score changes).
      const sbMap = new Map(backfill ? [] : (old.scoreboard || []).map(x => [x.week, x]));
      // Basketball scores are skipped: Sleeper's data doesn't add up game-by-game locked lineups the way the app does.
      for (let w = backfill ? 1 : Math.max(1, lw - 3); sport !== 'nba' && w <= lw; w++) {
        try {
          const ms = (await get(`/league/${lg.league_id}/matchups/${w}`)) || [];
          const groups = new Map();
          for (const m of ms) {
            if (m.matchup_id == null) continue;
            if (!groups.has(m.matchup_id)) groups.set(m.matchup_id, []);
            groups.get(m.matchup_id).push({ r: m.roster_id, p: Math.round((m.points || 0) * 100) / 100 });
          }
          sbMap.set(w, { week: w, games: [...groups.values()] });
        } catch (e) { console.warn(`Matchups ${lg.name} week ${w}: ${e.message}`); }
      }
      const scoreboard = sport === 'nba' ? [] : [...sbMap.values()].sort((a, b) => b.week - a.week);

      // True Max PF (basketball only). Whole roster counts (bench, IR and taxi); set maxPfExcludeTaxi in config.json to leave taxi out.
      // First run reads every regular-season week, later runs re-read only the last two.
      let maxPf = null;
      if (sport === 'nba') {
        const lastReg = Number(lg.settings?.playoff_week_start || 19) - 1;
        const upto = Math.min(lw, lastReg);
        const fresh = !old?.maxPf || old.maxPf.season !== state.seasonUsed || old.maxPf.v !== 2;
        const wkMap = fresh ? {} : { ...old.maxPf.weeks };
        const taxiOf = new Map(rosters.map(r => [r.roster_id, new Set(r.taxi || [])]));
        for (let w = fresh ? 1 : Math.max(1, upto - 1); w <= upto; w++) {
          try {
            const ms = (await get(`/league/${lg.league_id}/matchups/${w}`)) || [];
            const out = {};
            for (const m of ms) {
              const taxi = taxiOf.get(m.roster_id) || new Set();
              const pool = Object.entries(m.players_points || {})
                .filter(([pid]) => !cfg.maxPfExcludeTaxi || !taxi.has(pid))
                .map(([pid, pts]) => [pts || 0, (players[pid] || [])[4] || [], pid]);
              const { tot, used } = bestLineup(pool);
              out[m.roster_id] = {
                t: Math.round(tot * 100) / 100,
                p: pool.map((x, i) => [x[2], Math.round(x[0] * 100) / 100, used.has(i) ? 1 : 0]).sort((a, b) => b[1] - a[1]),
              };
            }
            wkMap[w] = out;
          } catch (e) { console.warn(`Max PF ${lg.name} week ${w}: ${e.message}`); }
        }
        const totals = {};
        Object.values(wkMap).forEach(o => Object.entries(o).forEach(([rid, v]) => { totals[rid] = (totals[rid] || 0) + v.t; }));
        owners.forEach(o => { o.maxPf = Math.round((totals[o.rosterId] || 0) * 100) / 100; });
        maxPf = { season: state.seasonUsed, v: 2, weeks: wkMap, through: upto };
      }

      // Season totals from every game (basketball only). Cached per league in data/stats-<league>.json.
      let topScorers = null;
      if (sport === 'nba') {
        const dbg = [];
        try {
          const scoring = lg.scoring_settings || {};
          const lastReg2 = Number(lg.settings?.playoff_week_start || 19) - 1;
          const upto2 = Math.min(lw, lastReg2);
          const file = `data/stats-${lg.league_id}.json`;
          const sig = JSON.stringify(scoring);
          const c = await readJson(file, null);
          const fresh2 = !c || c.v !== 1 || String(c.season) !== String(state.seasonUsed) || c.sig !== sig;
          const wk = fresh2 ? {} : c.weeks;
          for (let w = fresh2 ? 1 : Math.max(1, upto2 - 1); w <= upto2; w++) {
            const got = await loadWeekStats(state.seasonUsed, w, scoring, dbg);
            if (got) wk[w] = got;
          }
          if (Object.keys(wk).length) {
            await fs.writeFile(file, JSON.stringify({ v: 1, season: state.seasonUsed, sig, weeks: wk }));
            const totals = {};
            Object.values(wk).forEach(o => Object.entries(o).forEach(([pid, v]) => { totals[pid] = (totals[pid] || 0) + v; }));
            // Spot checks so a wrong scoring match is easy to spot: set "statsCheck" in config.json.
            for (const ck of cfg.statsCheck || []) {
              const pid = Object.keys(players).find(i => players[i][0] === ck.player);
              dbg.push({ check: ck.player, week: ck.week, expected: ck.expected, got: pid ? (wk[ck.week] || {})[pid] ?? null : 'player not found' });
            }
            const nowOwner = {};
            rosters.forEach(r => (r.players || []).forEach(pid => { nowOwner[pid] = owners.find(o => o.rosterId === r.roster_id)?.name || ''; }));
            const byPos = {};
            Object.keys(totals).sort((a, b) => totals[b] - totals[a]).forEach(pid => {
              const pos = (players[pid] || [])[1];
              if (!pos) return;
              (byPos[pos] = byPos[pos] || []);
              if (byPos[pos].length < 20) byPos[pos].push([pid, Math.round(totals[pid] * 100) / 100, nowOwner[pid] || 'FA']);
            });
            topScorers = { season: state.seasonUsed, through: upto2, byPos };
          }
        } catch (e) { dbg.push({ error: e.message }); }
        await fs.writeFile(`data/stats-debug-${lg.league_id}.json`, JSON.stringify({ league: lg.name, at: new Date(now).toISOString(), entries: dbg }, null, 1));
      }

      // Only ship names for players we actually mention.
      const ids = new Set();
      owners.forEach(o => { o.starters.forEach(i => ids.add(i)); o.history.forEach(h => [...h.added, ...h.removed, ...(h.moves || []).flatMap(m => [m.from, m.to])].forEach(i => { if (i && i !== '0') ids.add(i); })); });
      transactions.forEach(t => { Object.keys(t.adds).forEach(i => ids.add(i)); Object.keys(t.drops).forEach(i => ids.add(i)); });
      if (topScorers) Object.values(topScorers.byPos).forEach(a => a.forEach(r => ids.add(r[0])));
      if (maxPf) Object.values(maxPf.weeks).forEach(o => Object.values(o).forEach(x => x.p.forEach(r => ids.add(r[0]))));
      const names = {};
      ids.forEach(i => { names[i] = players[i] || [i, '', '']; });

      leaguesOut.push({
        id: lg.league_id, name: lg.name, commish, sport, season: state.seasonUsed, week: lw,
        owners, transactions, scoreboard, maxPf, topScorers, activity: { season: state.seasonUsed, v: 3, weeks: actWeeks }, players: names,
      });
    } catch (e) {
      console.warn(`League ${lg.name} failed: ${e.message}`);
      if (old) leaguesOut.push(old);
    }
  }
}

await fs.mkdir('data', { recursive: true });
await fs.rm('data/debug.json', { force: true }); // remove the temporary debug file
await fs.writeFile(DATA, JSON.stringify({ checkedAt: now, username: cfg.username, leagues: leaguesOut, trending }));
console.log(`Saved ${leaguesOut.length} leagues`);
