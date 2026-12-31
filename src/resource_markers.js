export const WORLD_LOCATIONS_API_URL =
  "https://goi-library.drpitlazar.us/api/server-config/world-locations";

export const WORLD_MAP_RESOURCES = [
  "WATER",
  "FARMS",
  "MINE",
  "OIL",
  "LUMBER",
  "MEDICINE",
];

export const RESOURCE_NAMES = {
  WATER: "Water",
  FARMS: "Farms",
  MINE: "Mine",
  OIL: "Oil",
  LUMBER: "Lumber",
  MEDICINE: "Medicine",
};

export function normalizeResourceType(raw) {
  if (typeof raw === "number" && Number.isInteger(raw)) {
    return WORLD_MAP_RESOURCES[raw] ?? null;
  }
  if (typeof raw === "string") {
    const normalized = raw.trim().toUpperCase();
    if (WORLD_MAP_RESOURCES.includes(normalized)) {
      return normalized;
    }
  }
  return null;
}

/**
 * Normalize either API-normalized world location objects ({ id, name, resources })
 * or raw WorldLocation entities ({ Id, Name, Resources }).
 */
export function parseWorldLocationResources(locations) {
  const byTerritoryId = new Map();
  if (!Array.isArray(locations)) return byTerritoryId;

  for (const loc of locations) {
    if (!loc || typeof loc !== "object") continue;
    const id = Number(loc.id ?? loc.Id);
    if (!Number.isInteger(id)) continue;

    const rawResources = Array.isArray(loc.resources)
      ? loc.resources
      : Array.isArray(loc.Resources)
        ? loc.Resources
        : [];

    const parsed = [];
    for (const entry of rawResources) {
      if (!entry || typeof entry !== "object") continue;
      const resource = normalizeResourceType(entry.resource ?? entry.Resource);
      const count = Number(entry.count ?? entry.Count);
      if (!resource || !Number.isFinite(count) || count <= 0) continue;
      parsed.push({ resource, count });
    }

    if (parsed.length > 0) {
      byTerritoryId.set(id, parsed);
    }
  }

  return byTerritoryId;
}

/**
 * Smoothly scales resource markers with map zoom so pins stay crisp and readable
 * without crowding neighboring territories when zoomed out.
 */
export function computeResourceMarkerScale(zoom) {
  return Math.min(1.08, Math.max(0.45, 0.78 * Math.pow(2, zoom * 0.72)));
}

/**
 * Computes non-overlapping marker positions and left/right count-pill orientation
 * for territories with resources.
 *
 * Each input entry: { territory: { id, name, capitol: [lat, lng] }, resources: [{ resource, count }] }
 * Returns items: { territory, resource, count, coords: [lat, lng], pillSide: "left" | "right" }
 */
export function computeResourceMarkerLayout(entries) {
  const MULTI_RESOURCE_SPACING = 46;
  const MIN_SEP_X = 44;
  const MIN_SEP_Y = 46;
  const MAX_NUDGE = 14;

  const items = [];
  for (const { territory, resources } of entries) {
    if (!territory || !Array.isArray(territory.capitol)) continue;
    if (!Array.isArray(resources) || resources.length === 0) continue;

    const [baseLat, baseLng] = territory.capitol;
    const countOnTerritory = resources.length;

    resources.forEach((res, idx) => {
      const spreadX =
        countOnTerritory > 1
          ? (idx - (countOnTerritory - 1) / 2) * MULTI_RESOURCE_SPACING
          : 0;

      items.push({
        territory,
        resource: res.resource,
        count: res.count,
        baseCoords: [baseLat, baseLng + spreadX],
        coords: [baseLat, baseLng + spreadX],
        groupSize: countOnTerritory,
        groupIndex: idx,
        pillSide: "right",
      });
    });
  }

  // Subtle deterministic separation for ultra-close markers so pin heads never bury each other.
  for (let iter = 0; iter < 4; iter++) {
    for (let i = 0; i < items.length; i++) {
      for (let j = i + 1; j < items.length; j++) {
        const a = items[i];
        const b = items[j];
        const dy = b.coords[0] - a.coords[0];
        const dx = b.coords[1] - a.coords[1];
        const absDx = Math.abs(dx);
        const absDy = Math.abs(dy);

        if (absDx < MIN_SEP_X && absDy < MIN_SEP_Y) {
          const overlapX = MIN_SEP_X - absDx;
          const overlapY = MIN_SEP_Y - absDy;

          if (overlapY <= overlapX) {
            const sign = dy >= 0 ? 1 : -1;
            const push = overlapY * 0.35;
            a.coords[0] -= sign * push;
            b.coords[0] += sign * push;
          } else {
            const sign = dx >= 0 ? 1 : -1;
            const push = overlapX * 0.35;
            a.coords[1] -= sign * push;
            b.coords[1] += sign * push;
          }
        }
      }
    }

    // Clamp nudge distance so every pin stays anchored near its territory capitol.
    for (const item of items) {
      const dLat = item.coords[0] - item.baseCoords[0];
      const dLng = item.coords[1] - item.baseCoords[1];
      const dist = Math.hypot(dLat, dLng);
      if (dist > MAX_NUDGE) {
        const ratio = MAX_NUDGE / dist;
        item.coords[0] = item.baseCoords[0] + dLat * ratio;
        item.coords[1] = item.baseCoords[1] + dLng * ratio;
      }
    }
  }

  // Flip the count pill to the left when a neighboring marker sits close on the right.
  const PILL_CHECK_X = 115;
  const PILL_CHECK_Y = 62;

  for (let i = 0; i < items.length; i++) {
    const a = items[i];

    // If a territory has multiple resources, face outer pills outward away from each other.
    if (a.groupSize > 1) {
      a.pillSide = a.groupIndex === 0 ? "left" : "right";
      continue;
    }

    let rightCrowd = 0;
    let leftCrowd = 0;

    for (let j = 0; j < items.length; j++) {
      if (i === j) continue;
      const b = items[j];
      const dy = Math.abs(b.coords[0] - a.coords[0]);
      if (dy >= PILL_CHECK_Y) continue;

      const verticalWeight = 1 - dy / PILL_CHECK_Y;
      const dx = b.coords[1] - a.coords[1];

      if (dx > 0 && dx < PILL_CHECK_X) {
        rightCrowd += verticalWeight * (1 - dx / PILL_CHECK_X);
      } else if (dx < 0 && dx > -PILL_CHECK_X) {
        leftCrowd += verticalWeight * (1 - -dx / PILL_CHECK_X);
      }
    }

    if (rightCrowd > 0.15 && leftCrowd + 0.05 < rightCrowd) {
      a.pillSide = "left";
    }
  }

  return items.map(({ territory, resource, count, coords, pillSide }) => ({
    territory,
    resource,
    count,
    coords,
    pillSide,
  }));
}

let cachedLocationsPromise = null;

/**
 * Fetches current server config WorldLocation territory resources from goi-library.
 */
export async function fetchWorldLocationResources({
  apiUrl = WORLD_LOCATIONS_API_URL,
  fetchFn = (...args) => fetch(...args),
  forceRefresh = false,
} = {}) {
  if (!forceRefresh && cachedLocationsPromise) {
    return cachedLocationsPromise;
  }

  const request = (async () => {
    const response = await fetchFn(apiUrl);
    if (!response.ok) {
      throw new Error(`Failed to fetch world locations (${response.status})`);
    }
    const data = await response.json();
    if (!data?.success || !Array.isArray(data.results)) {
      throw new Error("Unexpected world-locations API response");
    }
    return {
      version: data.version ?? null,
      byTerritoryId: parseWorldLocationResources(data.results),
    };
  })();

  cachedLocationsPromise = request;
  try {
    return await request;
  } catch (err) {
    if (cachedLocationsPromise === request) {
      cachedLocationsPromise = null;
    }
    throw err;
  }
}
