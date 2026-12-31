export const TERRITORY_CONFLICTS_API_URL =
  "https://goi-library.drpitlazar.us/api/territory-conflicts";

export const FACTION_SHORT_NAMES = {
  0: "Indep",
  1: "Fjord",
  2: "Anglean",
  3: "Chaladon",
  4: "Merc",
  5: "Arashi",
  6: "Yesha",
};

// High-contrast progress bar fills tuned for dark battle cards while preserving each faction's hue.
export const FACTION_BAR_COLORS = {
  0: "#7a7a7a",
  1: "#7d49b5",
  2: "#0d74b8",
  3: "#5c9653",
  4: "#b5ae2f",
  5: "#a87300",
  6: "#a82618",
};

export const DIAMOND_SYMBOL = "\u2666";

function normalizeConflictSide(row) {
  let efforts = Number(row.efforts ?? 0);
  let goal = Number(row.goal ?? 0);
  let additionalGoal = Number(row.additionalGoal ?? 0);
  if (!Number.isFinite(efforts)) efforts = 0;
  if (!Number.isFinite(goal)) goal = 0;
  if (!Number.isFinite(additionalGoal)) additionalGoal = 0;

  let totalGoal = Math.max(0, goal + additionalGoal);
  let progress = totalGoal > 0 ? Math.max(0, Math.min(1, efforts / totalGoal)) : 0;
  let percent = Math.floor(progress * 100);

  return {
    id: row.id ?? null,
    factionId: Number(row.factionId ?? 0),
    isDefender: Boolean(row.isDefender),
    efforts,
    goal,
    additionalGoal,
    totalGoal,
    progress,
    percent,
    wall: Number(row.wall ?? 0) || 0,
    leadersDeployedCount: Number(row.leadersDeployedCount ?? 0) || 0,
  };
}

/**
 * Group flat territory_conflict rows from /api/territory-conflicts into structured
 * battle objects with paired attacker and defender sides.
 */
export function groupConflictsIntoBattles(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return [];

  let byTerritory = new Map();
  for (let row of rows) {
    if (!row || typeof row !== "object") continue;
    let territoryId = Number(row.territoryId);
    if (!Number.isInteger(territoryId)) continue;

    let bucket = byTerritory.get(territoryId);
    if (!bucket) {
      bucket = {
        territoryId,
        createdAt: row.createdAt ?? null,
        submissionId: row.submissionId ?? null,
        attackers: [],
        defenders: [],
      };
      byTerritory.set(territoryId, bucket);
    }

    let side = normalizeConflictSide(row);
    if (side.isDefender) {
      bucket.defenders.push(side);
    } else {
      bucket.attackers.push(side);
    }
  }

  let battles = [];
  for (let bucket of byTerritory.values()) {
    let pairCount = Math.max(bucket.attackers.length, bucket.defenders.length);
    for (let i = 0; i < pairCount; i++) {
      let attacker = bucket.attackers[i] ?? bucket.attackers[0] ?? null;
      let defender = bucket.defenders[i] ?? bucket.defenders[0] ?? null;
      if (!attacker && !defender) continue;
      battles.push({
        territoryId: bucket.territoryId,
        createdAt: bucket.createdAt,
        submissionId: bucket.submissionId,
        attacker,
        defender,
      });
    }
  }

  return battles.sort((a, b) => a.territoryId - b.territoryId);
}

/**
 * Build alliance groups from live territory states (allianceId) when available,
 * falling back to configured alliance1Factions vs remaining playable factions.
 */
export function buildAllianceGroups({
  liveTerritoryStates = null,
  alliance1Factions = [1, 3, 6],
  playableFactionIds = [1, 2, 3, 4, 5, 6],
} = {}) {
  let byAllianceId = new Map();
  if (Array.isArray(liveTerritoryStates)) {
    for (let row of liveTerritoryStates) {
      let fid = Number(row?.factionId);
      let aid = Number(row?.allianceId);
      if (Number.isInteger(fid) && fid > 0 && Number.isInteger(aid) && aid > 0) {
        if (!byAllianceId.has(aid)) byAllianceId.set(aid, new Set());
        byAllianceId.get(aid).add(fid);
      }
    }
  }

  if (byAllianceId.size >= 2) {
    let groups = [...byAllianceId.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, factionSet], idx) => {
        let factionIds = [...factionSet].sort((a, b) => a - b);
        return {
          key: `alliance:${idx + 1}`,
          index: idx + 1,
          factionIds,
        };
      });
    return groups;
  }

  let a1Set = new Set(
    alliance1Factions.filter((id) => playableFactionIds.includes(id))
  );
  let a1 = playableFactionIds.filter((id) => a1Set.has(id));
  let a2 = playableFactionIds.filter((id) => !a1Set.has(id));

  let groups = [];
  if (a1.length > 0) {
    groups.push({ key: "alliance:1", index: 1, factionIds: a1 });
  }
  if (a2.length > 0) {
    groups.push({ key: "alliance:2", index: 2, factionIds: a2 });
  }
  return groups;
}

/**
 * Filter battles by perspective:
 * - "all": every battle
 * - "faction:<id>": battles involving that faction
 * - "alliance:<index>": battles involving any faction in that alliance group
 */
export function filterBattlesByPerspective(
  battles,
  perspective = "all",
  allianceGroups = []
) {
  if (!Array.isArray(battles) || battles.length === 0) {
    return {
      battles: [],
      summary: { total: 0, attacks: 0, defenses: 0, isFiltered: perspective !== "all" },
    };
  }

  if (!perspective || perspective === "all") {
    return {
      battles: battles.map((battle) => ({ ...battle, perspectiveRole: null })),
      summary: {
        total: battles.length,
        attacks: battles.length,
        defenses: battles.length,
        isFiltered: false,
      },
    };
  }

  let targetFactions = new Set();
  if (perspective.startsWith("faction:")) {
    let id = Number(perspective.slice("faction:".length));
    if (Number.isInteger(id) && id > 0) targetFactions.add(id);
  } else if (perspective.startsWith("alliance:")) {
    let group = allianceGroups.find((g) => g.key === perspective);
    if (group) {
      for (let fid of group.factionIds) targetFactions.add(fid);
    }
  }

  let filtered = [];
  let attacks = 0;
  let defenses = 0;

  for (let battle of battles) {
    let isAtk =
      battle.attacker !== null && targetFactions.has(battle.attacker.factionId);
    let isDef =
      battle.defender !== null && targetFactions.has(battle.defender.factionId);

    if (!isAtk && !isDef) continue;

    if (isAtk) attacks += 1;
    if (isDef) defenses += 1;

    let perspectiveRole =
      isAtk && isDef ? "both" : isAtk ? "attacker" : "defender";
    filtered.push({ ...battle, perspectiveRole });
  }

  return {
    battles: filtered,
    summary: {
      total: filtered.length,
      attacks,
      defenses,
      isFiltered: true,
    },
  };
}

/**
 * Smoothly scales battle markers with zoom so they stay legible when zoomed out
 * and crisp when zoomed in.
 */
export function computeBattleMarkerScale(zoom) {
  return Math.min(1.08, Math.max(0.58, 0.84 * Math.pow(2, zoom * 0.52)));
}

/**
 * Compute non-overlapping anchor coordinates for battle markers so neighboring
 * contested territories remain legible.
 */
export function computeBattleMarkerLayout(entries) {
  const SAME_TERRITORY_GAP_Y = 56;
  const MIN_SEP_X = 110;
  const MIN_SEP_Y = 54;
  const MAX_NUDGE = 28;

  let byTerritoryCount = new Map();
  for (let entry of entries) {
    let tid = entry.territory?.id;
    byTerritoryCount.set(tid, (byTerritoryCount.get(tid) ?? 0) + 1);
  }
  let seenIndex = new Map();

  let items = [];
  for (let entry of entries) {
    if (!entry.territory || !Array.isArray(entry.territory.capitol)) continue;
    let tid = entry.territory.id;
    let idx = seenIndex.get(tid) ?? 0;
    seenIndex.set(tid, idx + 1);
    let countOnTerritory = byTerritoryCount.get(tid) ?? 1;

    let [baseLat, baseLng] = entry.territory.capitol;
    let spreadY =
      countOnTerritory > 1 ? -idx * SAME_TERRITORY_GAP_Y : 0;

    items.push({
      ...entry,
      baseCoords: [baseLat + spreadY, baseLng],
      coords: [baseLat + spreadY, baseLng],
    });
  }

  for (let iter = 0; iter < 5; iter++) {
    for (let i = 0; i < items.length; i++) {
      for (let j = i + 1; j < items.length; j++) {
        let a = items[i];
        let b = items[j];
        let dy = b.coords[0] - a.coords[0];
        let dx = b.coords[1] - a.coords[1];
        let absDx = Math.abs(dx);
        let absDy = Math.abs(dy);

        if (absDx < MIN_SEP_X && absDy < MIN_SEP_Y) {
          let overlapX = MIN_SEP_X - absDx;
          let overlapY = MIN_SEP_Y - absDy;

          if (overlapY <= overlapX) {
            let sign = dy >= 0 ? 1 : -1;
            let push = overlapY * 0.35;
            a.coords[0] -= sign * push;
            b.coords[0] += sign * push;
          } else {
            let sign = dx >= 0 ? 1 : -1;
            let push = overlapX * 0.35;
            a.coords[1] -= sign * push;
            b.coords[1] += sign * push;
          }
        }
      }
    }

    for (let item of items) {
      let dLat = item.coords[0] - item.baseCoords[0];
      let dLng = item.coords[1] - item.baseCoords[1];
      let dist = Math.hypot(dLat, dLng);
      if (dist > MAX_NUDGE) {
        let ratio = MAX_NUDGE / dist;
        item.coords[0] = item.baseCoords[0] + dLat * ratio;
        item.coords[1] = item.baseCoords[1] + dLng * ratio;
      }
    }
  }

  return items.map(({ baseCoords, ...rest }) => rest);
}

/**
 * Format leader vote diamonds matching world-map-battles (diamond per leader above 1).
 */
export function formatLeaderDiamonds(leaderCount) {
  return leaderCount > 1 ? DIAMOND_SYMBOL.repeat(leaderCount - 1) : "";
}

/**
 * Fetch current territory conflicts from goi-library.
 */
export async function fetchTerritoryConflicts({
  apiUrl = TERRITORY_CONFLICTS_API_URL,
  fetchFn = (...args) => fetch(...args),
} = {}) {
  let response = await fetchFn(apiUrl);
  if (!response.ok) {
    throw new Error(`Failed to fetch territory conflicts (${response.status})`);
  }
  let data = await response.json();
  if (!data?.success || !Array.isArray(data.results)) {
    throw new Error("Unexpected territory-conflicts API response");
  }
  let battles = groupConflictsIntoBattles(data.results);
  let createdAt = data.results[0]?.createdAt ?? null;
  let submissionId = data.results[0]?.submissionId ?? null;
  return { battles, createdAt, submissionId };
}
