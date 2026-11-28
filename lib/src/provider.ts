import type { DetailProvider, ISOCode } from "react-svg-worldmap";
import {
  createFailedDetailResult,
  createReadyDetailResult,
  createUnavailableDetailResult,
} from "react-svg-worldmap";
import type { Bounds, RegionStore } from "./store.js";
import { levelForScale } from "./store.js";

export interface RegionsDetailProviderOptions {
  /**
   * Only these countries (ISO 3166-1 alpha-2 codes) get regions. Default:
   * every country in the package.
   */
  countries?: readonly string[];
  /** Countries that never get regions. Applied after `countries`. */
  exclude?: readonly string[];
  /**
   * `"governing"` (default): only levels of government between the country
   * and its municipalities. `"all"`: every first-level administrative
   * division (Natural Earth admin-1).
   */
  tier?: "governing" | "all";
}

/** The view react-svg-worldmap 3 passes to `loadRegions` and `viewKey`. */
export interface RegionsView {
  scale: number;
  bounds: [[number, number], [number, number]];
}

/** A `DetailProvider` that loads only the regions in view. */
export interface RegionsDetailProvider extends DetailProvider {
  loadRegions: (
    countryCode: ISOCode,
    view?: RegionsView,
  ) => ReturnType<DetailProvider["loadRegions"]>;
  viewKey: (countryCode: ISOCode, view: RegionsView) => string;
}

type Store = RegionStore;

// Before a country's level-0 file has loaded, the key follows a grid of the
// view, so the map asks again (and gets only the chunks in view) once it has.
const gridSize = { 1: 10, 2: 2.5 };

function toBounds({
  bounds: [[west, south], [east, north]],
}: RegionsView): Bounds {
  return [west, south, east, north];
}

// When the next zoom step (2x) reaches a finer level, download its chunks
// for the middle of the view while the browser is idle.
function scheduleIdle(task: () => void): void {
  if (typeof globalThis.requestIdleCallback === "function")
    globalThis.requestIdleCallback(task, { timeout: 2000 });
  else setTimeout(task, 200);
}

export function createProviderFromStore(
  store: Store,
  options: RegionsDetailProviderOptions = {},
): RegionsDetailProvider {
  const only =
    options.countries != null
      ? new Set(options.countries.map((code) => code.toUpperCase()))
      : undefined;
  const excluded = new Set(
    (options.exclude ?? []).map((code) => code.toUpperCase()),
  );

  function supports(countryCode: ISOCode): boolean {
    const code = countryCode.toUpperCase();
    if (only && !only.has(code)) return false;
    if (excluded.has(code)) return false;
    return store.has(code);
  }

  // Each country, level and view is prefetched once. The set is cleared
  // when it grows large, so a long session does not keep every key.
  const prefetched = new Set<string>();
  const maxPrefetched = 500;
  function prefetchNextLevel(countryCode: ISOCode, view: RegionsView): void {
    const level = levelForScale(view.scale);
    const next = levelForScale(view.scale * 2);
    if (next === level || !supports(countryCode)) return;
    const [west, south, east, north] = toBounds(view);
    const key = [countryCode, next, west, south, east, north]
      .map((value) => (typeof value === "number" ? value.toFixed(1) : value))
      .join("|");
    if (prefetched.has(key)) return;
    if (prefetched.size >= maxPrefetched) prefetched.clear();
    prefetched.add(key);
    if (west > east) {
      // Across the antimeridian: the whole view.
      scheduleIdle(() =>
        store.prefetch(countryCode, next, [west, south, east, north]),
      );
      return;
    }
    // The next step shows the middle half of the view.
    const quarterX = (east - west) / 4;
    const quarterY = (north - south) / 4;
    const middle: Bounds = [
      west + quarterX,
      south + quarterY,
      east - quarterX,
      north - quarterY,
    ];
    scheduleIdle(() => store.prefetch(countryCode, next, middle));
  }

  // The key last returned for each country, and the chunks it stands for
  // once known. While the chunks in view stay the same, the key does too,
  // so the map does not ask again (with a loading and a ready status) when
  // a key made before the country's level-0 file loaded is replaced.
  const lastKeys = new Map<string, { key: string; chunks?: string }>();

  return {
    supports,
    // Its only side effect is to schedule an idle-time prefetch, once per
    // country, level and view.
    viewKey(countryCode, view) {
      prefetchNextLevel(countryCode, view);
      const code = countryCode.toUpperCase();
      const level = levelForScale(view.scale);
      const bounds = toBounds(view);
      const chunks = store.viewKey(code, level, bounds);
      const last = lastKeys.get(code);
      if (chunks != null && last?.chunks === chunks) return last.key;
      let key = chunks;
      if (key == null) {
        const size = gridSize[level as 1 | 2];
        const cell = (value: number) => Math.floor(value / size);
        key = `${level}~${cell(bounds[0])},${cell(bounds[1])},${cell(
          bounds[2],
        )},${cell(bounds[3])}`;
      }
      lastKeys.set(code, { key, ...(chunks != null ? { chunks } : {}) });
      return key;
    },
    async loadRegions(countryCode, view) {
      if (!supports(countryCode)) {
        return createUnavailableDetailResult(
          countryCode,
          `No regions for ${countryCode.toUpperCase()}.`,
        );
      }
      try {
        // Without a view (react-svg-worldmap 2.x), the whole country at
        // level 1.
        const collection = await (view
          ? store.load(countryCode, levelForScale(view.scale), toBounds(view))
          : store.load(countryCode, 1));
        // A key made before the level-0 file loaded now stands for the
        // chunks just loaded.
        if (view) {
          const code = countryCode.toUpperCase();
          const last = lastKeys.get(code);
          if (last && last.chunks == null) {
            lastKeys.set(code, {
              key: last.key,
              chunks:
                store.viewKey(
                  code,
                  levelForScale(view.scale),
                  toBounds(view),
                ) ?? "",
            });
          }
        }
        if (!collection || collection.regions.length === 0)
          return createUnavailableDetailResult(countryCode);
        return createReadyDetailResult(collection);
      } catch (error) {
        return createFailedDetailResult(
          countryCode,
          error instanceof Error
            ? `Regions for ${countryCode.toUpperCase()} could not be loaded: ${
                error.message
              }`
            : undefined,
        );
      }
    },
  };
}
