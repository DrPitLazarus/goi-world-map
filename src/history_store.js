export const TERRITORY_STATES_API_URL =
  "https://goi-library.drpitlazar.us/api/territory-states";

const DB_NAME = "goi-world-map-history";
const DB_VERSION = 1;
const STORE_NAME = "warSnapshots";
const ACTIVE_SYNC_TTL_MS = 30_000;
const INCREMENTAL_OVERLAP_MS = 1_000;

/**
 * Returns true if the war has no end date or its end date is in the future.
 */
export function isWarActive(war, now = new Date()) {
  if (!war || war.end == null || war.end === "") return true;
  const endTime = Date.parse(war.end);
  if (Number.isNaN(endTime)) return true;
  return endTime > now.getTime();
}

/**
 * Sort wars newest-first by start timestamp (fallback to id descending).
 */
export function sortWarsNewestFirst(wars) {
  return [...wars].sort((a, b) => {
    const startDiff = Date.parse(b.start) - Date.parse(a.start);
    if (!Number.isNaN(startDiff) && startDiff !== 0) return startDiff;
    return String(b.id).localeCompare(String(a.id));
  });
}

/**
 * Group flat territory state rows from ?get=all or ?sid= into compact snapshots
 * sorted by submissionId ascending.
 */
export function groupRowsIntoSnapshots(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const bySid = new Map();

  for (const row of rows) {
    if (row == null || row.submissionId == null) continue;
    const sid = Number(row.submissionId);
    let snapshot = bySid.get(sid);
    if (!snapshot) {
      snapshot = {
        submissionId: sid,
        createdAt: row.createdAt,
        results: [],
      };
      bySid.set(sid, snapshot);
    }
    snapshot.results.push({
      territoryId: row.territoryId,
      factionId: row.factionId,
      allianceId: row.allianceId,
    });
  }

  return [...bySid.values()].sort((a, b) => a.submissionId - b.submissionId);
}

/**
 * Filter snapshots to those falling within a war's [start, end] bounds.
 */
export function filterSnapshotsForWar(snapshots, war) {
  if (!war) return snapshots;
  const startMs = Date.parse(war.start);
  const endMs = war.end != null ? Date.parse(war.end) : null;

  return snapshots.filter((snap) => {
    const snapMs = Date.parse(snap.createdAt);
    if (Number.isNaN(snapMs)) return true;
    if (!Number.isNaN(startMs) && snapMs < startMs) return false;
    if (endMs !== null && !Number.isNaN(endMs) && snapMs > endMs) return false;
    return true;
  });
}

/**
 * Merge existing and incoming snapshots deduplicating by submissionId.
 */
export function mergeSnapshots(existingSnapshots, incomingSnapshots) {
  const bySid = new Map();
  for (const snap of existingSnapshots) {
    bySid.set(snap.submissionId, snap);
  }
  let addedCount = 0;
  for (const snap of incomingSnapshots) {
    if (!bySid.has(snap.submissionId)) {
      addedCount += 1;
      bySid.set(snap.submissionId, snap);
    } else if (
      bySid.get(snap.submissionId).results.length === 0 &&
      snap.results.length > 0
    ) {
      bySid.set(snap.submissionId, snap);
    }
  }
  const snapshots = [...bySid.values()].sort(
    (a, b) => a.submissionId - b.submissionId
  );
  return { snapshots, addedCount };
}

/**
 * Compute an ISO timestamp slightly before the last cached snapshot so incremental
 * ?from= fetches never miss snapshots due to sub-millisecond DB timestamps.
 */
export function getIncrementalFromIso(snapshots, warStart) {
  if (!Array.isArray(snapshots) || snapshots.length === 0) return null;
  let latestMs = -Infinity;
  for (const snap of snapshots) {
    const ms = Date.parse(snap.createdAt);
    if (!Number.isNaN(ms) && ms > latestMs) {
      latestMs = ms;
    }
  }
  if (!Number.isFinite(latestMs)) return null;

  let fromMs = latestMs - INCREMENTAL_OVERLAP_MS;
  const startMs = Date.parse(warStart);
  if (!Number.isNaN(startMs) && fromMs < startMs) {
    fromMs = startMs;
  }
  return new Date(fromMs).toISOString();
}

function createIdbBackend() {
  let dbPromise = null;

  function openDb() {
    if (typeof indexedDB === "undefined") return Promise.resolve(null);
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve) => {
      try {
        const request = indexedDB.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            db.createObjectStore(STORE_NAME, { keyPath: "warId" });
          }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    return dbPromise;
  }

  return {
    async get(warId) {
      const db = await openDb();
      if (!db) return null;
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(STORE_NAME, "readonly");
          const req = tx.objectStore(STORE_NAME).get(warId);
          req.onsuccess = () => resolve(req.result ?? null);
          req.onerror = () => resolve(null);
        } catch {
          resolve(null);
        }
      });
    },
    async put(record) {
      const db = await openDb();
      if (!db) return;
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(STORE_NAME, "readwrite");
          tx.objectStore(STORE_NAME).put(record);
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        } catch {
          resolve();
        }
      });
    },
  };
}

/**
 * Creates a history store that manages fetching wars, caching immutable war
 * snapshots in memory + IndexedDB, and incrementally syncing active wars.
 */
export function createHistoryStore({
  baseApiUrl = TERRITORY_STATES_API_URL,
  fetchFn = (...args) => fetch(...args),
  storage = createIdbBackend(),
  nowFn = () => new Date(),
  activeSyncTtlMs = ACTIVE_SYNC_TTL_MS,
} = {}) {
  let cachedWars = null;
  let warsInFlight = null;
  const warMemoryCache = new Map();
  const warInFlight = new Map();

  async function fetchJson(url) {
    const response = await fetchFn(url);
    if (!response.ok) {
      throw new Error(`API request failed (${response.status})`);
    }
    return response.json();
  }

  async function fetchWars({ forceRefresh = false } = {}) {
    if (!forceRefresh && cachedWars !== null) {
      return cachedWars;
    }
    if (warsInFlight) return warsInFlight;

    warsInFlight = (async () => {
      const data = await fetchJson(`${baseApiUrl}?get=wars`);
      if (!data?.success || !Array.isArray(data.wars)) {
        throw new Error("Unexpected wars API response");
      }
      cachedWars = sortWarsNewestFirst(data.wars);
      return cachedWars;
    })();

    try {
      return await warsInFlight;
    } finally {
      warsInFlight = null;
    }
  }

  async function getCachedRecord(warId) {
    if (warMemoryCache.has(warId)) {
      return warMemoryCache.get(warId);
    }
    const stored = await storage.get(warId);
    if (stored && Array.isArray(stored.snapshots)) {
      warMemoryCache.set(warId, stored);
      return stored;
    }
    return null;
  }

  async function saveCachedRecord(record) {
    warMemoryCache.set(record.warId, record);
    await storage.put(record);
  }

  /**
   * Loads snapshots for the given war object { id, start, end }.
   * - Completed wars are served entirely from cache after first load.
   * - Active wars (and wars that recently ended since last cached) use
   *   incremental ?from=<iso>&get=all requests to fetch only new snapshots.
   */
  async function loadWarSnapshots(war, { forceRefresh = false } = {}) {
    if (!war || !war.id) {
      return {
        snapshots: [],
        fromCache: true,
        addedCount: 0,
        active: false,
        syncError: null,
      };
    }

    const inFlightKey = `${war.id}:${forceRefresh ? "force" : "auto"}`;
    if (warInFlight.has(inFlightKey)) {
      return warInFlight.get(inFlightKey);
    }

    const task = (async () => {
      const now = nowFn();
      const active = isWarActive(war, now);
      const cached = await getCachedRecord(war.id);

      // Ended war already finalized in cache with matching end timestamp: zero API calls.
      if (!active && cached?.complete && cached.end === (war.end ?? null)) {
        return {
          snapshots: cached.snapshots,
          fromCache: true,
          addedCount: 0,
          active: false,
          syncError: null,
        };
      }

      // Active war synced very recently: avoid redundant network calls unless forced.
      if (
        active &&
        !forceRefresh &&
        cached &&
        typeof cached.lastSyncedAt === "number" &&
        now.getTime() - cached.lastSyncedAt < activeSyncTtlMs
      ) {
        return {
          snapshots: cached.snapshots,
          fromCache: true,
          addedCount: 0,
          active: true,
          syncError: null,
        };
      }

      const existingSnapshots = cached?.snapshots ?? [];
      const fromIso = getIncrementalFromIso(existingSnapshots, war.start);

      let requestUrl;
      if (fromIso) {
        const params = new URLSearchParams({
          from: fromIso,
          get: "all",
        });
        if (war.end != null && war.end !== "") {
          params.set("to", war.end);
        }
        requestUrl = `${baseApiUrl}?${params.toString()}`;
      } else {
        const params = new URLSearchParams({
          war: war.id,
          get: "all",
        });
        requestUrl = `${baseApiUrl}?${params.toString()}`;
      }

      try {
        const data = await fetchJson(requestUrl);
        if (!data?.success || !Array.isArray(data.results)) {
          throw new Error("Unexpected territory-states API response");
        }

        const incoming = filterSnapshotsForWar(
          groupRowsIntoSnapshots(data.results),
          war
        );
        const { snapshots, addedCount } = mergeSnapshots(
          existingSnapshots,
          incoming
        );

        const record = {
          warId: war.id,
          end: war.end ?? null,
          complete: !active,
          snapshots,
          lastSyncedAt: now.getTime(),
        };
        await saveCachedRecord(record);

        return {
          snapshots,
          fromCache: false,
          addedCount,
          active,
          syncError: null,
        };
      } catch (err) {
        // If we already have cached snapshots, degrade gracefully instead of failing.
        if (existingSnapshots.length > 0) {
          return {
            snapshots: existingSnapshots,
            fromCache: true,
            addedCount: 0,
            active,
            syncError: err instanceof Error ? err.message : String(err),
          };
        }
        throw err;
      }
    })();

    warInFlight.set(inFlightKey, task);
    try {
      return await task;
    } finally {
      warInFlight.delete(inFlightKey);
    }
  }

  return {
    fetchWars,
    loadWarSnapshots,
    isWarActive: (war) => isWarActive(war, nowFn()),
  };
}
