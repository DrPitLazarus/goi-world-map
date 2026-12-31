import L from "leaflet";
import { format, formatDistanceToNowStrict } from "date-fns";
import terrBounds from "./territory_bounds";
import terrMeta from "./territory_meta";
import factions from "./factions";
import monumentData from "./monuments";
import {
  TERRITORY_STATES_API_URL,
  createHistoryStore,
  isWarActive,
} from "./history_store";
import {
  RESOURCE_NAMES,
  computeResourceMarkerLayout,
  computeResourceMarkerScale,
  fetchWorldLocationResources,
} from "./resource_markers";
import {
  findMatchHighlightRange,
  searchTerritories,
} from "./territory_search";
import {
  FACTION_BAR_COLORS,
  FACTION_SHORT_NAMES,
  buildAllianceGroups,
  computeBattleMarkerLayout,
  computeBattleMarkerScale,
  fetchTerritoryConflicts,
  filterBattlesByPerspective,
  formatLeaderDiamonds,
} from "./battles";
import assetMap from "../assets/map_compressed.png";
import assetMonumentIcon from "../assets/monuments/monument-icon.png";
import assetResourceMarker from "../assets/resources/marker.png";
import assetResourceMarkerShadow from "../assets/resources/marker-shadow.png";
import assetResourceMedicine from "../assets/resources/medicine.png";
import assetResourceFarm from "../assets/resources/farm.png";
import assetResourceLumber from "../assets/resources/lumber.png";
import assetResourceMine from "../assets/resources/mine.png";
import assetResourceOil from "../assets/resources/oil.png";
import assetResourceWater from "../assets/resources/water.png";

const RESOURCE_ICONS = {
  WATER: assetResourceWater,
  FARMS: assetResourceFarm,
  MINE: assetResourceMine,
  OIL: assetResourceOil,
  LUMBER: assetResourceLumber,
  MEDICINE: assetResourceMedicine,
};

// padding allows rendering outside of the visible area, preventing redraws when panning
let theMap = L.map("map", {
  attributionControl: false,
  center: [1024, 1024],
  crs: L.CRS.Simple,
  inertia: true,
  maxBoundsViscosity: 1,
  maxZoom: 1,
  minZoom: -1,
  renderer: L.svg({ padding: 1 }),
  wheelPxPerZoomLevel: 250,
  zoom: -0.5,
  zoomDelta: 0.25,
  zoomSnap: 0,
});

// uncomment to get mouse position in console
// theMap.addEventListener("mousemove", (event) => {
//   let lat = Math.round(event.latlng.lat * 100000) / 100000;
//   let lng = Math.round(event.latlng.lng * 100000) / 100000;
//   console.log(lat, lng);
// });

let attribution = L.control
  .attribution({
    prefix: `<a href="https://github.com/DrPitLazarus/goi-world-map" target="_blank">goi-world-map</a>`,
  })
  .addTo(theMap);
attribution.addAttribution("Assets &copy; Muse Games");

// [bottom, left], [top, right]
let bounds = [
  [0, 0],
  [2048, 2048],
];
theMap.setMaxBounds(bounds);
let mapImage = L.imageOverlay(assetMap, bounds).addTo(theMap);

const PAINTER_COLOR_UNCLAIMED = "#AAA";
let painterColor = PAINTER_COLOR_UNCLAIMED;
let painterEnabled = false;
let painterCycle = true;
// Default Alliance config:
let allianceMode = true;
let alliance1Factions = [1, 3, 6];
let alliance1ColorIndex = 1;
let alliance2ColorIndex = 4;
// History Viewer variables:
const historyStore = createHistoryStore();
let historyViewerEnabled = false;
let stopHistoryPlayback = () => {};
let historyKeyPrevious = ",";
let historyKeyNext = ".";
let latestLiveSnapshot = null;

// add setInteractivity to layer
// https://github.com/Leaflet/Leaflet/issues/5442#issuecomment-424014428
L.Layer.prototype.setInteractive = function (interactive) {
  if (this.getLayers) {
    this.getLayers().forEach((layer) => {
      layer.setInteractive(interactive);
    });
    return;
  }
  if (!this._path) {
    return;
  }
  this.options.interactive = interactive;
  if (interactive) {
    L.DomUtil.addClass(this._path, "leaflet-interactive");
  } else {
    L.DomUtil.removeClass(this._path, "leaflet-interactive");
  }
};

let overlayTerritory = L.featureGroup()
  // ability to click territories to paint
  .on("click contextmenu dblclick", (e) => {
    if (e.type === "dblclick") {
      // Prevent double click to zoom.
      L.DomEvent.stopPropagation(e);
      return;
    }

    let terrMetaRef = terrMeta.find((terr) => terr.refBounds === e.sourceTarget);

    if (painterCycle) {
      let currentColor = e.sourceTarget.options.color;
      let currentColorIndex = colorToFactionId(currentColor);
      let newColorIndex = 0;

      if (allianceMode) {
        newColorIndex =
          currentColorIndex === alliance1ColorIndex
            ? alliance2ColorIndex
            : alliance1ColorIndex;
      } else {
        // Non-allianceMode painterCycle
        // Left click increase color index / right click decrease.
        newColorIndex = e.type === "click" ? currentColorIndex + 1 : currentColorIndex - 1;
        if (newColorIndex > factions.length - 1) {
          newColorIndex = 0;
        }
        if (newColorIndex < 0) {
          newColorIndex = factions.length - 1;
        }
        terrMetaRef.lastFaction = newColorIndex;
      }
      painterColor = factions[newColorIndex].color;
    } else {
      // Non-painterCycle mode
      terrMetaRef.lastFaction = colorToFactionId(painterColor);
    }

    paintTerritory(e.sourceTarget, painterColor);

    if (allianceMode && !painterCycle) {
      updateAllianceModePaint();
    }
  })
  .addTo(theMap);
let overlayCapitols = L.layerGroup().addTo(theMap);
let overlayResources = L.featureGroup().addTo(theMap);
let overlayBattles = L.featureGroup().addTo(theMap);
let overlayHighlight = L.layerGroup().addTo(theMap);
// Didn't addTo(theMap) so it isn't enabled by default.
let overlayMonuments = L.featureGroup();
let overlayPathways = L.layerGroup();

function updateMarkerScales() {
  let zoom = theMap.getZoom();
  let container = theMap.getContainer();
  container.style.setProperty(
    "--resource-marker-scale",
    computeResourceMarkerScale(zoom).toFixed(3)
  );
  container.style.setProperty(
    "--battle-marker-scale",
    computeBattleMarkerScale(zoom).toFixed(3)
  );
}
theMap.on("zoom zoomend", updateMarkerScales);
updateMarkerScales();

let baseMaps = { "The Map": mapImage };
let overlayMaps = {
  "Territory Bounds": overlayTerritory,
  "Capitol Markers": overlayCapitols,
  "Resource Markers": overlayResources,
  "Battles": overlayBattles,
  "Monuments": overlayMonuments,
  "Pathways": overlayPathways,
};

// Battles state:
let battlesData = [];
let battlesUpdatedAt = null;
let battlesSubmissionId = null;
let battlesPerspective = "all";
let battlesAllianceGroups = buildAllianceGroups({ alliance1Factions });
let refreshBattlesDropdownOptions = () => {};
let renderBattlesLayer = () => {};

// extend the normal layer control to add territory bounds painter
L.Control.Layers.Custom = L.Control.Layers.extend({
  _initLayout: function () {
    L.Control.Layers.prototype._initLayout.call(this);
    L.DomUtil.create("div", "leaflet-control-layers-separator", this._section);
    let painterElement = createTerritoryBoundsPainterElement();
    let allianceElement = createAllianceConfigElement();
    let battlesElement = createBattlesConfigElement();
    let historyViewerElement = createHistoryViewerElement();

    // last step: move the element into the layer control
    this._section.appendChild(painterElement);
    this._section.appendChild(allianceElement);
    this._section.appendChild(battlesElement);
    this._section.appendChild(historyViewerElement);
  },
});

function createTerritoryBoundsPainterElement() {
  let painterDiv = document.querySelector("territory-bounds-painter");
  let painterDivSection = document.querySelector("territory-bounds-painter > section");
  let painterCheckbox = document.querySelector("#painter-checkbox");
  painterCheckbox.addEventListener("change", (e) => {
    painterEnabled = e.target.checked;
    overlayTerritory.setInteractive(painterEnabled);
    theMap.getContainer().classList.toggle("painter-active", painterEnabled);
    painterDivSection.classList.toggle("hidden");
  });
  let painterPaints = document.querySelector("paints");
  painterPaints.addEventListener("change", (e) => {
    if (e.target.value === "cycle") {
      painterCycle = true;
      return;
    }
    painterCycle = false;
    painterColor = factions.find((fac) => fac.id === parseInt(e.target.value)).color;
  });

  // populate painter paints
  let toAddToInnerHtml = "";
  toAddToInnerHtml += `<label><input type="radio" class="leaflet-control-layers-selector" name="painter-radio" value="cycle" checked>Cycle (Left+/Right-)</label>`;
  for (let faction of factions) {
    toAddToInnerHtml += `<label><input type="radio" class="leaflet-control-layers-selector" name="painter-radio" value="${faction.id}">${faction.name}</label>`;
  }
  painterPaints.innerHTML = toAddToInnerHtml;

  // buttons
  let painterReset = document.querySelector("#painter-reset");
  painterReset.addEventListener("click", resetAllTerritoriesPaint);

  let painterLatestState = document.querySelector("#painter-latest-state");
  painterLatestState.addEventListener("click", () => {
    stopHistoryPlayback();
    paintTerritoriesFromApi();
  });

  let painterPaintAll = document.querySelector("#paint-all");
  painterPaintAll.addEventListener("click", () => {
    paintAllTerritories(painterColor);
  });

  let painterRandomizeAll = document.querySelector("#randomize-all");
  painterRandomizeAll.addEventListener("click", paintAllTerritoriesRandomized);
  return painterDiv;
}

function createAllianceConfigElement() {
  let element = document.querySelector("alliance-config");
  let elementSection = document.querySelector("alliance-config > section");
  let sectionCheckbox = document.querySelector("#alliance-checkbox");
  elementSection.classList.toggle("hidden", !sectionCheckbox.checked);
  sectionCheckbox.addEventListener("change", (e) => {
    elementSection.classList.toggle("hidden", !e.target.checked);
  });
  let alliance1ColorDropdown = document.querySelector("#alliance-1-color-dropdown");
  let alliance2ColorDropdown = document.querySelector("#alliance-2-color-dropdown");

  // Populate alliance 1 checkboxes.
  let alliance1FactionsElement = document.querySelector("#alliance-1-factions");
  alliance1FactionsElement.innerHTML = (() => {
    let newInnerHtml = ``;
    for (let faction of factions.filter((faction) => faction.id > 0)) {
      let isDefaultSelected = alliance1Factions.includes(faction.id) ? "checked" : "";
      newInnerHtml += `<label><input type="checkbox" class="leaflet-control-layers-selector" value="${faction.id}" ${isDefaultSelected}/> <span>${faction.name}</span></label>`;
    }
    return newInnerHtml;
  })();
  let alliance1FactionsCheckboxes =
    alliance1FactionsElement.querySelectorAll(`input[type="checkbox"]`);

  // Populate alliance faction colors.
  let toAddToInnerHtml = ``;
  for (let faction of factions.filter((faction) => faction.id > 0)) {
    let isDefaultSelected = faction.id === alliance1ColorIndex ? "selected" : "";
    toAddToInnerHtml += `<option value="${faction.id}" ${isDefaultSelected}>${faction.name}</option>`;
  }
  alliance1ColorDropdown.innerHTML = toAddToInnerHtml;

  toAddToInnerHtml = ``;
  for (let faction of factions.filter((faction) => faction.id > 0)) {
    let isDefaultSelected = faction.id === alliance2ColorIndex ? "selected" : "";
    toAddToInnerHtml += `<option value="${faction.id}" ${isDefaultSelected}>${faction.name}</option>`;
  }
  alliance2ColorDropdown.innerHTML = toAddToInnerHtml;

  // Buttons
  let applyButton = document.querySelector("#alliance-apply");
  let values = [];
  applyButton.addEventListener("click", (e) => {
    console.time("allianceApplyPaint");
    allianceMode = true;
    updateAllianceModeStatus();
    let nextAlliance1Factions = [];
    alliance1ColorIndex = parseInt(alliance1ColorDropdown.value);
    alliance2ColorIndex = parseInt(alliance2ColorDropdown.value);
    // Get values from the checkboxes.
    values = [];
    for (let checkbox of alliance1FactionsCheckboxes) {
      let factionId = parseInt(checkbox.value);
      let isFaction1 = checkbox.checked;
      let allianceColorId = isFaction1
        ? parseInt(alliance1ColorDropdown.value)
        : parseInt(alliance2ColorDropdown.value);
      let color = factions.find((fac) => fac.id === allianceColorId).color;
      values.push({
        factionId,
        isFaction1,
        color,
      });
      if (isFaction1) {
        nextAlliance1Factions.push(factionId);
      }
    }
    alliance1Factions = nextAlliance1Factions;
    // Paint!
    for (let territory of terrMeta.filter((terr) => terr.lastFaction > 0)) {
      let color = values.find((val) => val.factionId === territory.lastFaction).color;
      paintTerritory(territory.refBounds, color);
    }
    if (e.isTrusted) {
      battlesAllianceGroups = buildAllianceGroups({ alliance1Factions });
      refreshBattlesDropdownOptions();
      if (battlesPerspective.startsWith("alliance:")) {
        renderBattlesLayer();
      }
    }
    console.timeEnd("allianceApplyPaint");
  });

  let removeButton = document.querySelector("#alliance-remove");
  removeButton.addEventListener("click", (e) => {
    console.time("allianceRemovePaint");
    allianceMode = false;
    updateAllianceModeStatus();
    // Paint!
    for (let territory of terrMeta.filter((terr) => terr.lastFaction > 0)) {
      let color = factions.find((fac) => fac.id === territory.lastFaction).color;
      paintTerritory(territory.refBounds, color);
    }
    console.timeEnd("allianceRemovePaint");
  });

  return element;
}

function createBattlesConfigElement() {
  let element = document.querySelector("battles-config");
  let elementSection = document.querySelector("battles-config > section");
  let sectionCheckbox = document.querySelector("#battles-config-checkbox");
  let summaryBadge = document.querySelector("#battles-summary-badge");
  let perspectiveDropdown = document.querySelector(
    "#battles-perspective-dropdown"
  );
  let refreshButton = document.querySelector("#battles-refresh-button");
  let statusDiv = document.querySelector("#battles-status");

  L.DomEvent.disableClickPropagation(element);
  L.DomEvent.disableScrollPropagation(element);

  elementSection.classList.toggle("hidden", !sectionCheckbox.checked);
  sectionCheckbox.addEventListener("change", (e) => {
    elementSection.classList.toggle("hidden", !e.target.checked);
  });

  function setStatus(message, isError = false) {
    statusDiv.textContent = message;
    statusDiv.classList.toggle("battles-status-error", isError);
  }

  function populatePerspectiveOptions() {
    let previousValue = battlesPerspective;
    let fragment = document.createDocumentFragment();

    let allOption = document.createElement("option");
    allOption.value = "all";
    allOption.textContent = "All Battles";
    fragment.appendChild(allOption);

    if (battlesAllianceGroups.length > 0) {
      let allianceOptGroup = document.createElement("optgroup");
      allianceOptGroup.label = "Alliances";
      for (let group of battlesAllianceGroups) {
        let opt = document.createElement("option");
        opt.value = group.key;
        let members = group.factionIds
          .map((fid) => FACTION_SHORT_NAMES[fid] ?? `#${fid}`)
          .join(" / ");
        opt.textContent = `Alliance ${group.index} (${members})`;
        allianceOptGroup.appendChild(opt);
      }
      fragment.appendChild(allianceOptGroup);
    }

    let factionOptGroup = document.createElement("optgroup");
    factionOptGroup.label = "Factions";
    for (let faction of factions.filter((f) => f.id > 0)) {
      let opt = document.createElement("option");
      opt.value = `faction:${faction.id}`;
      opt.textContent = faction.name;
      factionOptGroup.appendChild(opt);
    }
    fragment.appendChild(factionOptGroup);

    perspectiveDropdown.replaceChildren(fragment);

    let hasPrev = [...perspectiveDropdown.options].some(
      (opt) => opt.value === previousValue
    );
    battlesPerspective = hasPrev ? previousValue : "all";
    perspectiveDropdown.value = battlesPerspective;
  }

  refreshBattlesDropdownOptions = populatePerspectiveOptions;

  renderBattlesLayer = function () {
    overlayBattles.clearLayers();
    let { battles, summary } = filterBattlesByPerspective(
      battlesData,
      battlesPerspective,
      battlesAllianceGroups
    );

    let entries = [];
    for (let battle of battles) {
      let territory = terrMeta.find((t) => t.id === battle.territoryId);
      if (!territory) continue;
      entries.push({ territory, battle });
    }

    let layout = computeBattleMarkerLayout(entries);
    for (let item of layout) {
      createBattleMarker(item.coords, item.territory, item.battle);
    }

    if (summary.isFiltered) {
      summaryBadge.textContent = `(${summary.attacks}A / ${summary.defenses}D)`;
    } else {
      summaryBadge.textContent = `(${summary.total})`;
    }

    let updatedSuffix = battlesUpdatedAt
      ? ` \u00B7 Updated ${timeAgo(battlesUpdatedAt)}`
      : "";
    if (summary.total === 0) {
      setStatus(`No active battles${updatedSuffix}`);
    } else if (summary.isFiltered) {
      setStatus(
        `${summary.attacks} Attacks, ${summary.defenses} Defenses${updatedSuffix}`
      );
    } else {
      setStatus(`${summary.total} Active Battles${updatedSuffix}`);
    }
  };

  perspectiveDropdown.addEventListener("change", () => {
    battlesPerspective = perspectiveDropdown.value;
    if (!theMap.hasLayer(overlayBattles)) {
      overlayBattles.addTo(theMap);
    }
    renderBattlesLayer();
  });

  refreshButton.addEventListener("click", async () => {
    refreshButton.disabled = true;
    setStatus("Refreshing battles...");
    try {
      await loadBattlesFromApi();
    } catch {
      setStatus("Failed to refresh battles.", true);
    } finally {
      refreshButton.disabled = false;
    }
  });

  populatePerspectiveOptions();
  return element;
}

function createHistoryViewerElement() {
  let historyViewerDiv = document.querySelector("history-viewer");
  let historySectionDiv = document.querySelector("history-viewer > section");
  let historyCheckbox = document.querySelector("#history-viewer-checkbox");
  let datasetDropdown = document.querySelector("#history-dataset-dropdown");
  let refreshButton = document.querySelector("#history-refresh-button");
  let snapshotDropdown = document.querySelector("#history-snapshot-dropdown");
  let snapshotCounter = document.querySelector("#history-snapshot-counter");
  let timelineSlider = document.querySelector("#history-timeline-slider");
  let firstButton = document.querySelector("#history-first-button");
  let prevButton = document.querySelector("#history-load-previous-button");
  let playPauseButton = document.querySelector("#history-play-pause-button");
  let nextButton = document.querySelector("#history-load-next-button");
  let lastButton = document.querySelector("#history-last-button");
  let speedDropdown = document.querySelector("#history-speed-dropdown");
  let loopCheckbox = document.querySelector("#history-loop-checkbox");
  let statusDiv = document.querySelector("#history-status");

  // Prevent map dragging/zooming when interacting with history controls or scrubbing.
  L.DomEvent.disableClickPropagation(historyViewerDiv);
  L.DomEvent.disableScrollPropagation(historyViewerDiv);
  for (let evt of ["mousedown", "pointerdown", "touchstart"]) {
    timelineSlider.addEventListener(evt, (e) => e.stopPropagation());
  }

  let wars = [];
  let selectedWarId = null;
  let currentSnapshots = [];
  let currentIndex = -1;
  let isPlaying = false;
  let playbackTimer = null;
  let isLoading = false;
  let loadRequestId = 0;

  function setStatus(message, isError = false) {
    statusDiv.textContent = message;
    statusDiv.classList.toggle("history-status-error", isError);
  }

  function getSelectedWar() {
    return wars.find((w) => w.id === selectedWarId) ?? null;
  }

  function getPlaybackDelayMs() {
    return Number.parseInt(speedDropdown.value, 10) || 750;
  }

  function updateControlsState() {
    let total = currentSnapshots.length;
    let hasSnapshots = total > 0 && currentIndex >= 0;

    datasetDropdown.disabled = isLoading || wars.length === 0;
    refreshButton.disabled = isLoading;
    snapshotDropdown.disabled = isLoading || total === 0;
    timelineSlider.disabled = isLoading || total <= 1;
    timelineSlider.max = String(Math.max(0, total - 1));
    timelineSlider.value = String(hasSnapshots ? currentIndex : 0);

    if (hasSnapshots && snapshotDropdown.selectedIndex !== currentIndex) {
      snapshotDropdown.selectedIndex = currentIndex;
    }

    snapshotCounter.textContent = hasSnapshots
      ? `${currentIndex + 1} / ${total}`
      : "0 / 0";

    firstButton.disabled = isLoading || !hasSnapshots || currentIndex <= 0;
    prevButton.disabled = isLoading || !hasSnapshots || currentIndex <= 0;
    playPauseButton.disabled = isLoading || total < 2;
    nextButton.disabled =
      isLoading || !hasSnapshots || currentIndex >= total - 1;
    lastButton.disabled =
      isLoading || !hasSnapshots || currentIndex >= total - 1;

    playPauseButton.textContent = isPlaying ? "\u23F8 Pause" : "\u25B6 Play";
    playPauseButton.setAttribute("aria-pressed", String(isPlaying));
  }

  function stopPlayback() {
    if (playbackTimer !== null) {
      window.clearTimeout(playbackTimer);
      playbackTimer = null;
    }
    if (isPlaying) {
      isPlaying = false;
      updateControlsState();
    }
  }
  stopHistoryPlayback = stopPlayback;

  function selectSnapshotAtIndex(index) {
    if (currentSnapshots.length === 0) return;
    let clamped = Math.max(0, Math.min(index, currentSnapshots.length - 1));
    currentIndex = clamped;
    let snapshot = currentSnapshots[clamped];
    applyTerritoryStates(snapshot.results, {
      createdAt: snapshot.createdAt,
      submissionId: snapshot.submissionId,
      isHistoric: true,
    });
    updateControlsState();
  }

  function scheduleNextPlaybackTick() {
    if (playbackTimer !== null) {
      window.clearTimeout(playbackTimer);
      playbackTimer = null;
    }
    if (!isPlaying) return;

    playbackTimer = window.setTimeout(() => {
      playbackTimer = null;
      if (!historyViewerEnabled || !isPlaying || currentSnapshots.length === 0) {
        stopPlayback();
        return;
      }
      if (currentIndex + 1 < currentSnapshots.length) {
        selectSnapshotAtIndex(currentIndex + 1);
        scheduleNextPlaybackTick();
      } else if (loopCheckbox.checked) {
        selectSnapshotAtIndex(0);
        scheduleNextPlaybackTick();
      } else {
        stopPlayback();
      }
    }, getPlaybackDelayMs());
  }

  function startPlayback() {
    if (isLoading || currentSnapshots.length < 2) return;
    if (currentIndex >= currentSnapshots.length - 1) {
      selectSnapshotAtIndex(0);
    }
    isPlaying = true;
    updateControlsState();
    scheduleNextPlaybackTick();
  }

  function togglePlayback() {
    if (isPlaying) {
      stopPlayback();
    } else {
      startPlayback();
    }
  }

  function renderWarsDropdown(preferredWarId = null) {
    let fragment = document.createDocumentFragment();
    if (wars.length === 0) {
      let opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "No wars available";
      fragment.appendChild(opt);
      selectedWarId = null;
    } else {
      for (let war of wars) {
        let opt = document.createElement("option");
        opt.value = war.id;
        let activeLabel = isWarActive(war) ? " (Active)" : "";
        opt.textContent = `${war.id} War${activeLabel}`;
        fragment.appendChild(opt);
      }
      let matching = wars.find((w) => w.id === preferredWarId);
      selectedWarId = matching ? matching.id : wars[0].id;
    }
    datasetDropdown.replaceChildren(fragment);
    if (selectedWarId !== null) {
      datasetDropdown.value = selectedWarId;
    }
  }

  function renderSnapshotsDropdown(snapshots) {
    let fragment = document.createDocumentFragment();
    if (snapshots.length === 0) {
      let opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "No snapshots available";
      fragment.appendChild(opt);
    } else {
      for (let snapshot of snapshots) {
        let opt = document.createElement("option");
        opt.value = String(snapshot.submissionId);
        opt.textContent = `#${snapshot.submissionId}. ${formatDate(snapshot.createdAt)}`;
        fragment.appendChild(opt);
      }
    }
    snapshotDropdown.replaceChildren(fragment);
  }

  async function loadSelectedWar({
    forceRefresh = false,
    preserveSubmissionId = null,
    wasAtLatest = false,
  } = {}) {
    let reqId = ++loadRequestId;
    stopPlayback();

    let war = getSelectedWar();
    if (!war) {
      currentSnapshots = [];
      currentIndex = -1;
      renderSnapshotsDropdown([]);
      updateControlsState();
      return;
    }

    isLoading = true;
    updateControlsState();
    setStatus(
      forceRefresh ? "Refreshing snapshots..." : "Loading snapshots..."
    );

    try {
      let result = await historyStore.loadWarSnapshots(war, { forceRefresh });
      if (reqId !== loadRequestId) return;

      currentSnapshots = result.snapshots;
      renderSnapshotsDropdown(currentSnapshots);

      if (currentSnapshots.length === 0) {
        currentIndex = -1;
      } else if (wasAtLatest && result.addedCount > 0) {
        currentIndex = currentSnapshots.length - 1;
      } else if (preserveSubmissionId !== null) {
        let preservedIdx = currentSnapshots.findIndex(
          (snap) => snap.submissionId === preserveSubmissionId
        );
        currentIndex =
          preservedIdx >= 0
            ? preservedIdx
            : result.active
              ? currentSnapshots.length - 1
              : 0;
      } else {
        currentIndex = result.active ? currentSnapshots.length - 1 : 0;
      }

      isLoading = false;
      if (currentIndex >= 0 && historyViewerEnabled) {
        selectSnapshotAtIndex(currentIndex);
      } else {
        updateControlsState();
      }

      if (result.syncError) {
        setStatus(
          `Showing ${currentSnapshots.length} cached (sync failed)`,
          true
        );
      } else if (currentSnapshots.length === 0) {
        setStatus(
          result.active
            ? "Active war \u2014 no snapshots yet."
            : "No snapshots for this war."
        );
      } else if (forceRefresh) {
        setStatus(
          result.addedCount > 0
            ? `+${result.addedCount} new (${currentSnapshots.length} total)`
            : `Up to date (${currentSnapshots.length} snapshots)`
        );
      } else if (result.active) {
        setStatus(
          `Active war \u00B7 ${currentSnapshots.length} snapshots${result.fromCache ? " (cached)" : ""}`
        );
      } else {
        setStatus(
          `${currentSnapshots.length} snapshots${result.fromCache ? " (cached)" : ""}`
        );
      }
    } catch (err) {
      if (reqId !== loadRequestId) return;
      console.error("Failed to load war snapshots:", err);
      isLoading = false;
      currentSnapshots = [];
      currentIndex = -1;
      renderSnapshotsDropdown([]);
      updateControlsState();
      setStatus("Failed to load snapshots.", true);
    }
  }

  async function loadWarsAndCurrentWar({ forceRefresh = false } = {}) {
    let prevWarId = selectedWarId;
    let prevSid = currentSnapshots[currentIndex]?.submissionId ?? null;
    let wasAtLatest =
      currentSnapshots.length > 0 &&
      currentIndex === currentSnapshots.length - 1;

    stopPlayback();
    isLoading = true;
    updateControlsState();
    setStatus(forceRefresh ? "Refreshing wars..." : "Loading wars...");

    try {
      wars = await historyStore.fetchWars({ forceRefresh });
      renderWarsDropdown(prevWarId);
      if (wars.length === 0) {
        isLoading = false;
        currentSnapshots = [];
        currentIndex = -1;
        renderSnapshotsDropdown([]);
        updateControlsState();
        setStatus("No wars found.");
        return;
      }
      let sameWar = prevWarId !== null && prevWarId === selectedWarId;
      await loadSelectedWar({
        forceRefresh,
        preserveSubmissionId: sameWar ? prevSid : null,
        wasAtLatest: sameWar && wasAtLatest,
      });
    } catch (err) {
      console.error("Failed to load wars list:", err);
      isLoading = false;
      if (wars.length === 0) {
        renderWarsDropdown();
      }
      updateControlsState();
      setStatus("Failed to load wars list.", true);
    }
  }

  historyCheckbox.addEventListener("change", async (e) => {
    historyViewerEnabled = e.target.checked;
    historySectionDiv.classList.toggle("hidden", !historyViewerEnabled);

    if (historyViewerEnabled) {
      if (wars.length === 0) {
        await loadWarsAndCurrentWar();
      } else {
        let prevSid = currentSnapshots[currentIndex]?.submissionId ?? null;
        let wasAtLatest =
          currentSnapshots.length > 0 &&
          currentIndex === currentSnapshots.length - 1;
        await loadSelectedWar({
          preserveSubmissionId: prevSid,
          wasAtLatest,
        });
      }
    } else {
      stopPlayback();
      if (
        latestLiveSnapshot &&
        Date.now() - latestLiveSnapshot.fetchedAt < 30_000
      ) {
        applyTerritoryStates(latestLiveSnapshot.results, {
          createdAt: latestLiveSnapshot.createdAt,
          submissionId: latestLiveSnapshot.submissionId,
          isHistoric: false,
        });
      } else {
        await paintTerritoriesFromApi();
      }
    }
  });

  datasetDropdown.addEventListener("change", () => {
    selectedWarId = datasetDropdown.value;
    loadSelectedWar();
  });

  refreshButton.addEventListener("click", () => {
    loadWarsAndCurrentWar({ forceRefresh: true });
  });

  snapshotDropdown.addEventListener("change", () => {
    stopPlayback();
    if (
      snapshotDropdown.selectedIndex >= 0 &&
      snapshotDropdown.selectedIndex < currentSnapshots.length
    ) {
      selectSnapshotAtIndex(snapshotDropdown.selectedIndex);
    }
  });

  timelineSlider.addEventListener("input", () => {
    stopPlayback();
    let idx = Number.parseInt(timelineSlider.value, 10);
    if (!Number.isNaN(idx) && idx >= 0 && idx < currentSnapshots.length) {
      selectSnapshotAtIndex(idx);
    }
  });

  firstButton.addEventListener("click", () => {
    stopPlayback();
    if (currentSnapshots.length > 0) selectSnapshotAtIndex(0);
  });

  prevButton.addEventListener("click", () => {
    stopPlayback();
    if (currentIndex > 0) selectSnapshotAtIndex(currentIndex - 1);
  });

  playPauseButton.addEventListener("click", togglePlayback);

  nextButton.addEventListener("click", () => {
    stopPlayback();
    if (currentIndex < currentSnapshots.length - 1) {
      selectSnapshotAtIndex(currentIndex + 1);
    }
  });

  lastButton.addEventListener("click", () => {
    stopPlayback();
    if (currentSnapshots.length > 0) {
      selectSnapshotAtIndex(currentSnapshots.length - 1);
    }
  });

  speedDropdown.addEventListener("change", () => {
    if (isPlaying) {
      scheduleNextPlaybackTick();
    }
  });

  document.addEventListener("keydown", (e) => {
    if (!historyViewerEnabled || isLoading || currentSnapshots.length === 0) {
      return;
    }
    let target = e.target;
    if (target instanceof HTMLElement) {
      if (target.closest("input, select, textarea")) return;
      if ((e.code === "Space" || e.key === " ") && target.closest("button, a")) {
        return;
      }
    }

    if (e.key === historyKeyPrevious) {
      stopPlayback();
      if (currentIndex > 0) selectSnapshotAtIndex(currentIndex - 1);
    } else if (e.key === historyKeyNext) {
      stopPlayback();
      if (currentIndex < currentSnapshots.length - 1) {
        selectSnapshotAtIndex(currentIndex + 1);
      }
    } else if (e.code === "Space" || e.key === " ") {
      e.preventDefault();
      togglePlayback();
    }
  });

  updateControlsState();
  return historyViewerDiv;
}

let layerControl = new L.Control.Layers.Custom(baseMaps, overlayMaps, {
  collapsed: true,
  hideSingleBase: true,
}).addTo(theMap);

function formatTerritoryResourcesLabel(territory) {
  if (!Array.isArray(territory.resources) || territory.resources.length === 0) {
    return "";
  }
  return territory.resources
    .map((r) => `${r.count} ${RESOURCE_NAMES[r.resource] ?? r.resource}`)
    .join(", ");
}

function createHighlightedNameNode(name, query) {
  let fragment = document.createDocumentFragment();
  let range = findMatchHighlightRange(name, query);
  if (!range) {
    fragment.appendChild(document.createTextNode(name));
    return fragment;
  }
  let [start, end] = range;
  if (start > 0) {
    fragment.appendChild(document.createTextNode(name.slice(0, start)));
  }
  let mark = document.createElement("mark");
  mark.textContent = name.slice(start, end);
  fragment.appendChild(mark);
  if (end < name.length) {
    fragment.appendChild(document.createTextNode(name.slice(end)));
  }
  return fragment;
}

function buildTerritoryPopupContent(territory) {
  let root = document.createElement("div");
  root.className = "territory-popup";

  let title = document.createElement("div");
  title.className = "territory-popup-title";
  title.textContent = territory.name;
  root.appendChild(title);

  let factionId = territory.lastFaction ?? 0;
  let faction =
    factions.find((f) => f.id === factionId) ??
    factions[0];
  let displayColor =
    territory.refBounds?.options?.color ?? faction.color ?? PAINTER_COLOR_UNCLAIMED;

  let ownerRow = document.createElement("div");
  ownerRow.className = "territory-popup-owner";
  let swatch = document.createElement("span");
  swatch.className = "territory-search-swatch";
  swatch.style.backgroundColor = displayColor;
  let ownerLabel = document.createElement("span");
  ownerLabel.textContent = faction.name;
  ownerRow.appendChild(swatch);
  ownerRow.appendChild(ownerLabel);
  root.appendChild(ownerRow);

  let resText = formatTerritoryResourcesLabel(territory);
  if (resText) {
    let resDiv = document.createElement("div");
    resDiv.className = "territory-popup-resources";
    resDiv.textContent = `Resources: ${resText}`;
    root.appendChild(resDiv);
  }

  return root;
}

let highlightedTerritoryPopup = null;
let onHighlightCleared = () => {};

function clearTerritoryHighlight() {
  overlayHighlight.clearLayers();
  if (highlightedTerritoryPopup) {
    let popupToClose = highlightedTerritoryPopup;
    highlightedTerritoryPopup = null;
    theMap.closePopup(popupToClose);
  }
  onHighlightCleared();
}

function locateTerritory(territory) {
  if (!territory) return;
  clearTerritoryHighlight();

  let boundsCoords = terrBounds[territory.boundsIndex]?.[1];
  if (boundsCoords) {
    L.polygon(boundsCoords, {
      color: "#ffe066",
      weight: 3,
      fillColor: "#ffe066",
      fillOpacity: 0.22,
      interactive: false,
      className: "territory-highlight-polygon",
    }).addTo(overlayHighlight);
  }

  L.circleMarker(territory.capitol, {
    radius: 11,
    color: "#ffffff",
    weight: 2.5,
    fillColor: "#ffe066",
    fillOpacity: 0.35,
    interactive: false,
    className: "territory-highlight-ring",
  }).addTo(overlayHighlight);

  // Use setView instead of flyTo so Leaflet clamps the destination inside maxBounds
  // before animating (preventing bounce-back on territories near map edges).
  let targetZoom = Math.max(theMap.getZoom(), 0.25);
  theMap.setView(territory.capitol, targetZoom, {
    animate: true,
    duration: 0.45,
  });

  let popup = L.popup({
    offset: [0, -10],
    autoPan: false,
  })
    .setLatLng(territory.capitol)
    .setContent(buildTerritoryPopupContent(territory))
    .openOn(theMap);

  highlightedTerritoryPopup = popup;
  popup.once("remove", () => {
    if (highlightedTerritoryPopup === popup) {
      highlightedTerritoryPopup = null;
      overlayHighlight.clearLayers();
      onHighlightCleared();
    }
  });
}

L.Control.TerritorySearch = L.Control.extend({
  options: {
    position: "topleft",
  },
  onAdd: function () {
    let container = L.DomUtil.create("div", "territory-search-control");
    L.DomEvent.disableClickPropagation(container);
    L.DomEvent.disableScrollPropagation(container);
    L.DomEvent.on(container, "click", L.DomEvent.stopPropagation);

    let inputWrap = L.DomUtil.create("div", "territory-search-input-wrap", container);

    let toggleBtn = L.DomUtil.create("button", "territory-search-toggle", inputWrap);
    toggleBtn.type = "button";
    toggleBtn.title = "Find territory (/)";
    toggleBtn.setAttribute("aria-label", "Find territory");
    toggleBtn.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>';

    let input = L.DomUtil.create("input", "territory-search-input", inputWrap);
    input.type = "text";
    input.placeholder = "Find territory... (/)";
    input.setAttribute("aria-label", "Find territory by name");
    input.setAttribute("autocomplete", "off");
    input.setAttribute("spellcheck", "false");

    let clearBtn = L.DomUtil.create("button", "territory-search-clear hidden", inputWrap);
    clearBtn.type = "button";
    clearBtn.title = "Clear search and highlight";
    clearBtn.setAttribute("aria-label", "Clear search");
    clearBtn.textContent = "\u00D7";

    let resultsList = L.DomUtil.create("ul", "territory-search-results hidden", container);
    resultsList.setAttribute("role", "listbox");

    let matches = [];
    let activeIndex = -1;
    let isOpen = false;
    let isHovered = false;

    function updateControlVisualState() {
      let hasHighlight = highlightedTerritoryPopup !== null;
      let showClear = input.value.length > 0 || hasHighlight;
      clearBtn.classList.toggle("hidden", !showClear);
      container.classList.toggle("has-highlight", hasHighlight);
    }

    onHighlightCleared = updateControlVisualState;

    function expand() {
      container.classList.add("expanded");
    }

    function collapseIfIdle() {
      if (isHovered || isOpen || document.activeElement === input) return;
      container.classList.remove("expanded");
    }

    function closeDropdown() {
      isOpen = false;
      activeIndex = -1;
      resultsList.classList.add("hidden");
    }

    function setActiveIndex(nextIndex) {
      let items = resultsList.querySelectorAll(".territory-search-item");
      if (items.length === 0) {
        activeIndex = -1;
        return;
      }
      activeIndex = ((nextIndex % items.length) + items.length) % items.length;
      items.forEach((el, idx) => {
        el.classList.toggle("active", idx === activeIndex);
        el.setAttribute("aria-selected", String(idx === activeIndex));
      });
      items[activeIndex].scrollIntoView({ block: "nearest" });
    }

    function selectTerritory(territory) {
      input.value = territory.name;
      closeDropdown();
      locateTerritory(territory);
      updateControlVisualState();
      input.blur();
      isHovered = false;
      collapseIfIdle();
    }

    function renderResults() {
      let query = input.value;
      matches = searchTerritories(terrMeta, query);
      activeIndex = matches.length > 0 && query.trim() !== "" ? 0 : -1;

      let fragment = document.createDocumentFragment();
      if (matches.length === 0) {
        let empty = document.createElement("li");
        empty.className = "territory-search-empty";
        empty.textContent = "No matching territories";
        fragment.appendChild(empty);
      } else {
        matches.forEach((territory, idx) => {
          let li = document.createElement("li");
          li.className = "territory-search-item";
          if (idx === activeIndex) li.classList.add("active");
          li.setAttribute("role", "option");
          li.setAttribute("aria-selected", String(idx === activeIndex));

          let swatch = document.createElement("span");
          swatch.className = "territory-search-swatch";
          let ownerColor =
            territory.refBounds?.options?.color ??
            factions.find((f) => f.id === territory.lastFaction)?.color ??
            PAINTER_COLOR_UNCLAIMED;
          swatch.style.backgroundColor = ownerColor;
          li.appendChild(swatch);

          let nameSpan = document.createElement("span");
          nameSpan.className = "territory-search-name";
          nameSpan.appendChild(createHighlightedNameNode(territory.name, query));
          li.appendChild(nameSpan);

          let resText = formatTerritoryResourcesLabel(territory);
          if (resText) {
            let metaSpan = document.createElement("span");
            metaSpan.className = "territory-search-meta";
            metaSpan.textContent = resText;
            li.appendChild(metaSpan);
          }

          // Keep mousedown from blurring input or reaching the map, and perform
          // selection on click so the click event never falls through to #map
          // and immediately closes the newly opened popup.
          li.addEventListener("mousedown", (e) => {
            L.DomEvent.stop(e);
          });
          li.addEventListener("click", (e) => {
            L.DomEvent.stop(e);
            selectTerritory(territory);
          });

          fragment.appendChild(li);
        });
      }

      resultsList.replaceChildren(fragment);
      isOpen = true;
      expand();
      resultsList.classList.remove("hidden");
      updateControlVisualState();
    }

    container.addEventListener("mouseenter", () => {
      isHovered = true;
      expand();
    });

    container.addEventListener("mouseleave", () => {
      isHovered = false;
      collapseIfIdle();
    });

    toggleBtn.addEventListener("mousedown", (e) => {
      L.DomEvent.stop(e);
    });
    toggleBtn.addEventListener("click", (e) => {
      L.DomEvent.stop(e);
      expand();
      input.focus();
      input.select();
    });

    input.addEventListener("focus", () => {
      expand();
      renderResults();
    });

    input.addEventListener("blur", () => {
      window.setTimeout(() => {
        if (document.activeElement !== input && !container.contains(document.activeElement)) {
          closeDropdown();
          collapseIfIdle();
        }
      }, 0);
    });

    input.addEventListener("input", () => {
      renderResults();
    });

    input.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        if (!isOpen) renderResults();
        else setActiveIndex(activeIndex + 1);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        if (!isOpen) renderResults();
        else setActiveIndex(activeIndex <= 0 ? matches.length - 1 : activeIndex - 1);
      } else if (e.key === "Enter") {
        e.preventDefault();
        if (!isOpen) renderResults();
        if (matches.length > 0) {
          let chosen = matches[activeIndex >= 0 ? activeIndex : 0];
          selectTerritory(chosen);
        }
      } else if (e.key === "Escape") {
        e.preventDefault();
        if (isOpen) {
          closeDropdown();
          input.blur();
          isHovered = false;
          collapseIfIdle();
        } else {
          input.value = "";
          clearTerritoryHighlight();
          updateControlVisualState();
          isHovered = false;
          collapseIfIdle();
        }
      }
    });

    clearBtn.addEventListener("mousedown", (e) => {
      L.DomEvent.stop(e);
    });
    clearBtn.addEventListener("click", (e) => {
      L.DomEvent.stop(e);
      input.value = "";
      closeDropdown();
      clearTerritoryHighlight();
      updateControlVisualState();
      input.focus();
    });

    document.addEventListener("mousedown", (e) => {
      if (!container.contains(e.target)) {
        if (isOpen) closeDropdown();
        isHovered = false;
        if (document.activeElement === input) input.blur();
        collapseIfIdle();
      }
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && highlightedTerritoryPopup !== null && !isOpen) {
        clearTerritoryHighlight();
        return;
      }
      if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey) return;
      let target = e.target;
      if (
        target instanceof HTMLElement &&
        target.closest("input, select, textarea, [contenteditable='true']")
      ) {
        return;
      }
      e.preventDefault();
      expand();
      input.focus();
      input.select();
    });

    return container;
  },
});

new L.Control.TerritorySearch().addTo(theMap);

// Import data into the overlays.
for (let [index, territory] of terrMeta.entries()) {
  // Create bounds polygon.
  let bounds = terrBounds[territory.boundsIndex][1];
  let territoryPolygon = L.polygon(bounds, {
    color: PAINTER_COLOR_UNCLAIMED,
    weight: 0,
    fillOpacity: 0.4,
    interactive: painterEnabled,
  }).addTo(overlayTerritory);
  // Create capitol marker.
  let capitolMarker = L.circleMarker(territory.capitol, {
    radius: 3,
    color: "#fff",
    fillOpacity: 1,
    weight: 1,
    interactive: false,
  }).addTo(overlayCapitols);
  // Create lines connecting adjacent territories for pathways.
  // I know it'll create duplicate lines on each other, but eh.
  for (let adjacentId of territory.adjacentIds) {
    let adjacentCoords = terrMeta.find((terr) => terr.id === adjacentId).capitol;
    let latlngs = [territory.capitol, adjacentCoords];
    L.polyline(latlngs, {
      opacity: 0.4,
      interactive: false,
    }).addTo(overlayPathways);
  }
  // Add references to terrMeta.
  terrMeta[index].refBounds = territoryPolygon;
  terrMeta[index].refCapitolMarker = capitolMarker;
  terrMeta[index].refResourceMarkers = [];
}

let monumentIcon = L.icon({
  iconUrl: assetMonumentIcon,
  iconSize: [50, 50],
  iconAnchor: [25, 25],
  popupAnchor: [0, -16],
});
monumentData.forEach((monument) => {
  createMonumentMarker(monument);
});

// the original 7 factions: https://trello.com/c/Ev9RfFv5/126-the-7-factions
function paintFactionBaseTerritories() {
  for (let territory of terrMeta) {
    let faction = factions.find((fac) => fac.id === territory.startingFactionId);
    territory.lastFaction = territory.factionId;
    paintTerritory(territory.refBounds, faction.color);
  }
}

let lastUpdate = null;
let lastUpdateAttrib = "";

function applyTerritoryStates(
  results,
  { createdAt = null, submissionId = null, isHistoric = false } = {}
) {
  if (!Array.isArray(results) || results.length === 0) {
    return false;
  }

  // List of all territory IDs. Remove from set when painted; reset remaining to unclaimed.
  let territoryIds = new Set(terrMeta.map((terr) => terr.id));
  let timestamp = createdAt ?? results[0]?.createdAt ?? null;

  if (timestamp) {
    lastUpdate = timestamp;
    attribution.removeAttribution(lastUpdateAttrib);
    let attribText = isHistoric
      ? `Historic: #${submissionId}. ${formatDate(lastUpdate)}`
      : `State updated ${timeAgo(lastUpdate)}`;
    attribution.addAttribution(attribText);
    lastUpdateAttrib = attribText;
  }

  for (let territory of results) {
    let ref = terrMeta.find((ter) => ter.id === territory.territoryId);
    let faction = factions.find((fac) => fac.id === territory.factionId);
    if (!ref || !faction) continue;
    ref.lastFaction = territory.factionId;
    if (!allianceMode || territory.factionId === 0) {
      paintTerritory(ref.refBounds, faction.color);
    }
    territoryIds.delete(ref.id);
  }
  for (let unclaimedTerritoryId of territoryIds) {
    let ref = terrMeta.find((terr) => terr.id === unclaimedTerritoryId);
    if (!ref) continue;
    ref.lastFaction = 0;
    paintTerritory(ref.refBounds, PAINTER_COLOR_UNCLAIMED);
  }
  updateAllianceModePaint();
  return true;
}

async function paintTerritoriesFromApi(customApiUrl = null) {
  let apiUri = TERRITORY_STATES_API_URL;
  let isCustomUrl = Boolean(customApiUrl && typeof customApiUrl === "string");
  if (isCustomUrl) {
    apiUri = customApiUrl;
  }
  try {
    let response = await fetch(apiUri);
    if (!response.ok) {
      console.error("API response not OK! :(");
      paintFactionBaseTerritories();
      return;
    }
    let data = await response.json();
    if (!Array.isArray(data?.results) || data.results.length === 0) {
      console.error("API response contained no territory states.");
      paintFactionBaseTerritories();
      return;
    }
    if (!isCustomUrl) {
      latestLiveSnapshot = {
        createdAt: data.results[0].createdAt,
        submissionId: data.results[0].submissionId ?? null,
        results: data.results,
        fetchedAt: Date.now(),
      };
      battlesAllianceGroups = buildAllianceGroups({
        liveTerritoryStates: data.results,
        alliance1Factions,
      });
      refreshBattlesDropdownOptions();
      if (battlesData.length > 0 && battlesPerspective.startsWith("alliance:")) {
        renderBattlesLayer();
      }
    }
    applyTerritoryStates(data.results, {
      createdAt: data.results[0].createdAt,
      submissionId: data.results[0].submissionId ?? null,
      isHistoric: false,
    });
  } catch (err) {
    console.error("Failed to fetch territory states:", err);
    paintFactionBaseTerritories();
  }
}

function formatDate(date) {
  return format(date, "yyyy-MM-dd HH:mm:ss");
}

function timeAgo(date) {
  return formatDistanceToNowStrict(date, { addSuffix: true, roundingMethod: "floor" });
}

function resetAllTerritoriesPaint() {
  paintAllTerritories(PAINTER_COLOR_UNCLAIMED);
  paintFactionBaseTerritories();
}

function paintTerritory(ref, color = PAINTER_COLOR_UNCLAIMED) {
  if (ref.options.color === color) return;
  ref.setStyle({ color: color });
}

function paintAllTerritories(color = PAINTER_COLOR_UNCLAIMED) {
  for (let territory of terrMeta) {
    territory.lastFaction = colorToFactionId(color);
    paintTerritory(territory.refBounds, color);
  }
  updateAllianceModePaint();
}

function paintAllTerritoriesRandomized() {
  let colors = [];
  for (let faction in factions) {
    colors.push(factions[faction].color);
  }
  for (let territory of terrMeta) {
    let randomColor = colors[Math.floor(Math.random() * colors.length)];
    territory.lastFaction = colorToFactionId(randomColor);
    paintTerritory(territory.refBounds, randomColor);
  }
  updateAllianceModePaint();
}

function createMonumentMarker(monumentData) {
  return L.marker(monumentData.position, { icon: monumentIcon })
    .bindPopup(`<img src="${monumentData.imageUrl}"/>${monumentData.text}`, {
      className: "monument-image",
    })
    .addTo(overlayMonuments);
}

function createResourceMarkerIcon({ resource, count, pillSide = "right" }) {
  let root = document.createElement("div");
  root.className =
    pillSide === "left" ? "resource-marker pill-left" : "resource-marker";

  let pill = document.createElement("div");
  pill.className = "resource-marker-pill";
  let countSpan = document.createElement("span");
  countSpan.className = "resource-marker-count";
  countSpan.textContent = String(count);
  pill.appendChild(countSpan);

  let shadowImg = document.createElement("img");
  shadowImg.className = "resource-marker-shadow";
  shadowImg.src = assetResourceMarkerShadow;
  shadowImg.alt = "";
  shadowImg.draggable = false;

  let pinImg = document.createElement("img");
  pinImg.className = "resource-marker-pin";
  pinImg.src = assetResourceMarker;
  pinImg.alt = "";
  pinImg.draggable = false;

  let symbolImg = document.createElement("img");
  symbolImg.className = "resource-marker-symbol";
  symbolImg.src = RESOURCE_ICONS[resource] ?? assetResourceMedicine;
  symbolImg.alt = RESOURCE_NAMES[resource] ?? resource;
  symbolImg.draggable = false;

  root.appendChild(shadowImg);
  root.appendChild(pill);
  root.appendChild(pinImg);
  root.appendChild(symbolImg);

  return L.divIcon({
    className: "resource-marker-host",
    iconSize: [0, 0],
    iconAnchor: [0, 0],
    html: root,
  });
}

function createResourceMarker(coords, { territory, resource, count, pillSide }) {
  let resourceName = RESOURCE_NAMES[resource] ?? resource;
  let tooltipLabel = territory?.name
    ? `${territory.name}: ${count} ${resourceName}`
    : `${count} ${resourceName}`;

  return L.marker(coords, {
    icon: createResourceMarkerIcon({ resource, count, pillSide }),
    riseOnHover: true,
    riseOffset: 500,
  })
    .bindTooltip(tooltipLabel, {
      direction: "top",
      offset: [0, -34],
    })
    .addTo(overlayResources);
}

async function loadTerritoryResourcesFromApi() {
  try {
    let { byTerritoryId } = await fetchWorldLocationResources();
    overlayResources.clearLayers();

    let entries = [];
    for (let territory of terrMeta) {
      territory.refResourceMarkers = [];
      let resources = byTerritoryId.get(territory.id) ?? [];
      territory.resources = resources;
      if (resources.length > 0) {
        entries.push({ territory, resources });
      }
    }

    let layout = computeResourceMarkerLayout(entries);
    for (let item of layout) {
      let marker = createResourceMarker(item.coords, item);
      item.territory.refResourceMarkers.push(marker);
    }
  } catch (err) {
    console.error("Failed to fetch territory resources:", err);
  }
}

const ATTACKER_ICON_SVG =
  '<svg class="battle-marker-role-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.5 17.5L3 6V3h3l11.5 11.5"/><path d="M13 19l6-6"/><path d="M16 16l4 4"/><path d="M19 21l2-2"/><path d="M9.5 17.5L21 6V3h-3L6.5 14.5"/><path d="M11 19l-6-6"/><path d="M8 16l-4 4"/><path d="M5 21l-2-2"/></svg>';

const DEFENDER_ICON_SVG =
  '<svg class="battle-marker-role-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>';

function createBattleMarkerRow(side, role, isPerspectiveSide) {
  let row = document.createElement("div");
  row.className = `battle-marker-row ${role}${isPerspectiveSide ? " is-perspective" : ""}`;

  let barColor = FACTION_BAR_COLORS[side.factionId] ?? FACTION_BAR_COLORS[0];
  let fill = document.createElement("div");
  fill.className = "battle-marker-fill";
  fill.style.width = `${Math.max(0, Math.min(100, side.progress * 100))}%`;
  fill.style.backgroundColor = barColor;
  row.appendChild(fill);

  let content = document.createElement("div");
  content.className = "battle-marker-content";

  let sideSpan = document.createElement("span");
  sideSpan.className = "battle-marker-side";
  sideSpan.innerHTML = role === "attacker" ? ATTACKER_ICON_SVG : DEFENDER_ICON_SVG;

  let nameSpan = document.createElement("span");
  nameSpan.className = "battle-marker-faction";
  let shortName = FACTION_SHORT_NAMES[side.factionId] ?? `#${side.factionId}`;
  let diamonds = formatLeaderDiamonds(side.leadersDeployedCount);
  nameSpan.textContent = diamonds ? `${shortName} ${diamonds}` : shortName;
  sideSpan.appendChild(nameSpan);

  let pctSpan = document.createElement("span");
  pctSpan.className = "battle-marker-pct";
  pctSpan.textContent = `${side.percent}%`;

  content.appendChild(sideSpan);
  content.appendChild(pctSpan);
  row.appendChild(content);

  return row;
}

function createBattleMarkerIcon(battle) {
  let root = document.createElement("div");
  let roleClass =
    battle.perspectiveRole === "attacker"
      ? " role-attacker"
      : battle.perspectiveRole === "defender"
        ? " role-defender"
        : "";
  root.className = `battle-marker${roleClass}`;

  if (battle.attacker) {
    let isPerspective =
      battle.perspectiveRole === "attacker" || battle.perspectiveRole === "both";
    root.appendChild(
      createBattleMarkerRow(battle.attacker, "attacker", isPerspective)
    );
  }
  if (battle.defender) {
    let isPerspective =
      battle.perspectiveRole === "defender" || battle.perspectiveRole === "both";
    root.appendChild(
      createBattleMarkerRow(battle.defender, "defender", isPerspective)
    );
  }

  return L.divIcon({
    className: "battle-marker-host",
    iconSize: [0, 0],
    iconAnchor: [0, 0],
    html: root,
  });
}

function buildBattlePopupSide(side, label) {
  let section = document.createElement("div");
  section.className = "battle-popup-side";

  let faction = factions.find((f) => f.id === side.factionId) ?? factions[0];
  let barColor = FACTION_BAR_COLORS[side.factionId] ?? faction.color;
  let diamonds = formatLeaderDiamonds(side.leadersDeployedCount);

  let header = document.createElement("div");
  header.className = "battle-popup-side-header";

  let nameWrap = document.createElement("span");
  nameWrap.className = "battle-popup-side-name";
  let swatch = document.createElement("span");
  swatch.className = "territory-search-swatch";
  swatch.style.backgroundColor = barColor;
  let nameText = document.createElement("span");
  nameText.textContent = `${label}: ${faction.name}${diamonds ? ` ${diamonds}` : ""}`;
  nameWrap.appendChild(swatch);
  nameWrap.appendChild(nameText);

  let pctText = document.createElement("strong");
  pctText.textContent = `${side.percent}%`;

  header.appendChild(nameWrap);
  header.appendChild(pctText);
  section.appendChild(header);

  let bar = document.createElement("div");
  bar.className = "battle-popup-bar";
  let fill = document.createElement("div");
  fill.className = "battle-popup-bar-fill";
  fill.style.width = `${Math.max(0, Math.min(100, side.progress * 100))}%`;
  fill.style.backgroundColor = barColor;
  bar.appendChild(fill);
  section.appendChild(bar);

  let effort = document.createElement("div");
  effort.className = "battle-popup-effort";
  let addGoalText =
    side.additionalGoal > 0
      ? ` (+${side.additionalGoal.toLocaleString()})`
      : "";
  effort.textContent = `Effort: ${side.efforts.toLocaleString()} / ${side.totalGoal.toLocaleString()}${addGoalText}`;
  section.appendChild(effort);

  return section;
}

function buildBattlePopupContent(territory, battle) {
  let root = document.createElement("div");
  root.className = "battle-popup";

  let header = document.createElement("div");
  header.className = "battle-popup-header";
  let title = document.createElement("div");
  title.className = "battle-popup-title";
  title.textContent = territory?.name ?? `Territory #${battle.territoryId}`;
  header.appendChild(title);
  root.appendChild(header);

  if (battle.attacker) {
    root.appendChild(buildBattlePopupSide(battle.attacker, "Attacker"));
  }
  if (battle.defender) {
    root.appendChild(buildBattlePopupSide(battle.defender, "Defender"));
  }

  let footer = document.createElement("div");
  footer.className = "battle-popup-footer";

  let updatedSpan = document.createElement("span");
  updatedSpan.textContent = battlesUpdatedAt
    ? `Updated ${timeAgo(battlesUpdatedAt)}`
    : "";
  footer.appendChild(updatedSpan);

  let detailsLink = document.createElement("a");
  detailsLink.href = battlesSubmissionId
    ? `https://goi-library.drpitlazar.us/world-map-battles/${battlesSubmissionId}`
    : "https://goi-library.drpitlazar.us/world-map-battles";
  detailsLink.target = "_blank";
  detailsLink.rel = "noopener noreferrer";
  detailsLink.textContent = "Details \u2197";
  footer.appendChild(detailsLink);

  root.appendChild(footer);
  return root;
}

function createBattleMarker(coords, territory, battle) {
  let atkName = battle.attacker
    ? `${FACTION_SHORT_NAMES[battle.attacker.factionId] ?? `#${battle.attacker.factionId}`} ${battle.attacker.percent}%`
    : "?";
  let defName = battle.defender
    ? `${FACTION_SHORT_NAMES[battle.defender.factionId] ?? `#${battle.defender.factionId}`} ${battle.defender.percent}%`
    : "?";
  let tooltipLabel = `${territory.name}: \u2694 ${atkName} vs \uD83D\uDEE1 ${defName}`;

  return L.marker(coords, {
    icon: createBattleMarkerIcon(battle),
    riseOnHover: true,
    riseOffset: 800,
    zIndexOffset: 250,
  })
    .bindTooltip(tooltipLabel, {
      direction: "bottom",
      offset: [0, 38],
    })
    .bindPopup(() => buildBattlePopupContent(territory, battle), {
      offset: [0, 6],
    })
    .addTo(overlayBattles);
}

async function loadBattlesFromApi() {
  try {
    let { battles, createdAt, submissionId } = await fetchTerritoryConflicts();
    battlesData = battles;
    battlesUpdatedAt = createdAt;
    battlesSubmissionId = submissionId;
    renderBattlesLayer();
  } catch (err) {
    console.error("Failed to fetch territory conflicts:", err);
    let statusDiv = document.querySelector("#battles-status");
    if (statusDiv) {
      statusDiv.textContent = "Failed to load battles.";
      statusDiv.classList.add("battles-status-error");
    }
    throw err;
  }
}

function updateAllianceModePaint() {
  let applyButton = document.querySelector("#alliance-apply");
  let clickEvent = new Event("click");
  if (allianceMode) {
    applyButton.dispatchEvent(clickEvent);
  }
}

function updateAllianceModeStatus() {
  let allianceStatusElement = document.querySelector("#alliance-status");
  allianceStatusElement.textContent = allianceMode ? "ON" : "OFF";
}

function colorToFactionId(color) {
  return factions.findIndex((fac) => fac.color === color);
}

// run once
await Promise.allSettled([
  paintTerritoriesFromApi(),
  loadTerritoryResourcesFromApi(),
  loadBattlesFromApi(),
]);
updateAllianceModeStatus();
