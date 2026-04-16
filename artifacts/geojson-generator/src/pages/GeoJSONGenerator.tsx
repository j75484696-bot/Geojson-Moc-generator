import { useState, useCallback, useRef, useEffect } from "react";
import { MapContainer, TileLayer, GeoJSON as GeoJSONLayer, useMap } from "react-leaflet";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import * as turf from "@turf/turf";
import type { FeatureCollection, Polygon, Feature, Position } from "geojson";

// ─── Types ────────────────────────────────────────────────────────────────────

interface GeneratorInputs {
  minLat: number;
  maxLat: number;
  minLng: number;
  maxLng: number;
  numPolygons: number;
  minVertices: number;
  maxVertices: number;
  minAreaHa: number;
  maxAreaHa: number;
}

interface PolygonCenter {
  lat: string;
  lng: string;
}

interface ValidationErrors {
  [key: string]: string;
}

// ─── Constants ────────────────────────────────────────────────────────────────

const MAX_RETRIES = 300;
const HA_TO_M2 = 10000;

const DEFAULT_INPUTS: GeneratorInputs = {
  minLat: -5,
  maxLat: 20,
  minLng: 10,
  maxLng: 40,
  numPolygons: 5,
  minVertices: 4,
  maxVertices: 7,
  minAreaHa: 500000,
  maxAreaHa: 2000000,
};

interface RegionPreset {
  label: string;
  minLat: number;
  maxLat: number;
  minLng: number;
  maxLng: number;
}

const REGION_PRESETS: RegionPreset[] = [
  { label: "Africa",        minLat: -35, maxLat: 37,  minLng: -18, maxLng: 52  },
  { label: "Europe",        minLat: 36,  maxLat: 71,  minLng: -11, maxLng: 40  },
  { label: "N. America",    minLat: 25,  maxLat: 70,  minLng: -130,maxLng: -60 },
  { label: "S. America",    minLat: -55, maxLat: 13,  minLng: -82, maxLng: -34 },
  { label: "Asia",          minLat: 10,  maxLat: 55,  minLng: 60,  maxLng: 135 },
  { label: "SE Asia",       minLat: -10, maxLat: 25,  minLng: 95,  maxLng: 141 },
  { label: "Australia",     minLat: -44, maxLat: -10, minLng: 113, maxLng: 154 },
  { label: "Middle East",   minLat: 12,  maxLat: 42,  minLng: 25,  maxLng: 63  },
];

const POLYGON_COLORS = [
  "#3b82f6", "#22c55e", "#ef4444", "#f59e0b", "#a855f7",
  "#06b6d4", "#ec4899", "#14b8a6", "#f97316", "#6366f1",
];

// ─── Leaflet Icon Fix ─────────────────────────────────────────────────────────

delete (L.Icon.Default.prototype as Record<string, unknown>)._getIconUrl;
L.Icon.Default.mergeOptions({
  iconRetinaUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon-2x.png",
  iconUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon.png",
  shadowUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-shadow.png",
});

// ─── Helpers ─────────────────────────────────────────────────────────────────

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

function randBetween(min: number, max: number): number {
  return min + Math.random() * (max - min);
}

/** Generate a random center lat/lng within the bounding box */
function randomCenter(inputs: GeneratorInputs): { lat: string; lng: string } {
  const lat = round6(randBetween(inputs.minLat, inputs.maxLat));
  const lng = round6(randBetween(inputs.minLng, inputs.maxLng));
  return { lat: String(lat), lng: String(lng) };
}

// ─── Polygon Generation ───────────────────────────────────────────────────────

/**
 * Build a single polygon Feature around a center point with a target area.
 * Angles are sorted CCW to prevent self-intersection.
 */
function buildPolygon(
  centerLat: number,
  centerLng: number,
  targetAreaM2: number,
  vertexCount: number
): Feature<Polygon> | null {
  const mPerDegLat = 111320;
  const mPerDegLng = 111320 * Math.cos((centerLat * Math.PI) / 180);

  const baseRadiusM = Math.sqrt(targetAreaM2 / Math.PI);
  const baseRadiusLat = baseRadiusM / mPerDegLat;
  const baseRadiusLng = baseRadiusM / mPerDegLng;

  // Random angles sorted CCW → no self-intersections
  const angles: number[] = Array.from({ length: vertexCount }, () => Math.random() * 2 * Math.PI);
  angles.sort((a, b) => a - b);

  const coords: Position[] = angles.map((angle) => {
    const r = 0.55 + Math.random() * 0.9; // radius jitter 55%–145%
    return [
      round6(centerLng + Math.cos(angle) * baseRadiusLng * r),
      round6(centerLat + Math.sin(angle) * baseRadiusLat * r),
    ];
  });
  coords.push([...coords[0]]); // close ring

  const feat = turf.polygon([coords]);
  const actualArea = turf.area(feat);
  if (actualArea === 0) return null;

  // Scale vertices around center to hit target area
  const scale = Math.sqrt(targetAreaM2 / actualArea);
  const scaled: Position[] = coords.slice(0, -1).map(([lng, lat]) => [
    round6(centerLng + (lng - centerLng) * scale),
    round6(centerLat + (lat - centerLat) * scale),
  ]);
  scaled.push([...scaled[0]]);

  const result = turf.polygon([scaled]);

  // Reject self-intersecting polygons (can occur when lat/lng degree scales differ)
  try {
    if (turf.kinks(result).features.length > 0) return null;
  } catch {
    return null;
  }

  return result;
}

function polygonsConflict(a: Feature<Polygon>, b: Feature<Polygon>): boolean {
  try {
    if (turf.intersect(turf.featureCollection([a, b]))) return true;
    if (turf.booleanContains(a, b) || turf.booleanContains(b, a)) return true;
    return false;
  } catch {
    return false;
  }
}

function ensureCCW(feat: Feature<Polygon>): Feature<Polygon> {
  return turf.rewind(feat, { reverse: false }) as Feature<Polygon>;
}

/**
 * Generate the full FeatureCollection.
 * centers[i] — if lat/lng are valid numbers, use that center; otherwise pick randomly.
 */
function generatePolygons(
  inputs: GeneratorInputs,
  centers: PolygonCenter[]
): { fc: FeatureCollection<Polygon>; generated: number; discarded: number } {
  const accepted: Feature<Polygon>[] = [];
  let discarded = 0;
  let attempts = 0;

  for (let i = 0; i < inputs.numPolygons; i++) {
    let placed = false;
    let perPolyAttempts = 0;
    const maxPerPoly = Math.ceil(MAX_RETRIES / inputs.numPolygons) + 20;

    while (!placed && perPolyAttempts < maxPerPoly) {
      perPolyAttempts++;
      attempts++;

      // Resolve center: manual if valid, else random
      const rawLat = parseFloat(centers[i]?.lat ?? "");
      const rawLng = parseFloat(centers[i]?.lng ?? "");
      const useManual = !isNaN(rawLat) && !isNaN(rawLng);
      const centerLat = useManual ? rawLat : randBetween(inputs.minLat, inputs.maxLat);
      const centerLng = useManual ? rawLng : randBetween(inputs.minLng, inputs.maxLng);

      const vertexCount =
        Math.floor(randBetween(inputs.minVertices, inputs.maxVertices + 1 - 1e-9));
      const targetAreaM2 = randBetween(inputs.minAreaHa * HA_TO_M2, inputs.maxAreaHa * HA_TO_M2);

      const poly = buildPolygon(centerLat, centerLng, targetAreaM2, vertexCount);
      if (!poly) { discarded++; continue; }

      // Area check
      const areaHa = turf.area(poly) / HA_TO_M2;
      if (areaHa < inputs.minAreaHa * 0.8 || areaHa > inputs.maxAreaHa * 1.2) {
        discarded++;
        continue;
      }

      // Overlap/containment check against already-accepted polygons
      let conflicts = false;
      for (const existing of accepted) {
        if (polygonsConflict(poly, existing)) { conflicts = true; break; }
      }
      if (conflicts) { discarded++; continue; }

      accepted.push(ensureCCW(poly));
      placed = true;
    }

    if (!placed) discarded++;
  }

  const fc: FeatureCollection<Polygon> = {
    type: "FeatureCollection",
    features: accepted.map((f, i) => ({
      ...f,
      properties: {
        id: i + 1,
        area_ha: round6(turf.area(f) / HA_TO_M2),
        vertices: f.geometry.coordinates[0].length - 1,
        center_lat: round6(turf.centroid(f).geometry.coordinates[1]),
        center_lng: round6(turf.centroid(f).geometry.coordinates[0]),
      },
    })),
  };

  return { fc, generated: accepted.length, discarded };
}

// ─── Validation ───────────────────────────────────────────────────────────────

function validateInputs(raw: Record<string, string>): {
  inputs: GeneratorInputs | null;
  errors: ValidationErrors;
} {
  const errors: ValidationErrors = {};
  const parse = (key: string, label: string, isInt = false): number | null => {
    const v = parseFloat(raw[key]);
    if (isNaN(v)) { errors[key] = `${label} must be a number`; return null; }
    if (isInt && !Number.isInteger(Number(raw[key]))) {
      errors[key] = `${label} must be a whole number`; return null;
    }
    return isInt ? Math.round(v) : v;
  };

  const minLat = parse("minLat", "Min Latitude");
  const maxLat = parse("maxLat", "Max Latitude");
  const minLng = parse("minLng", "Min Longitude");
  const maxLng = parse("maxLng", "Max Longitude");
  const numPolygons = parse("numPolygons", "Number of Polygons", true);
  const minVertices = parse("minVertices", "Min Vertices", true);
  const maxVertices = parse("maxVertices", "Max Vertices", true);
  const minAreaHa = parse("minAreaHa", "Min Area");
  const maxAreaHa = parse("maxAreaHa", "Max Area");

  if (minLat !== null && maxLat !== null && minLat >= maxLat) errors.maxLat = "Must be > Min Latitude";
  if (minLng !== null && maxLng !== null && minLng >= maxLng) errors.maxLng = "Must be > Min Longitude";
  if (minLat !== null && (minLat < -90 || minLat > 90)) errors.minLat = "Must be −90 to 90";
  if (maxLat !== null && (maxLat < -90 || maxLat > 90)) errors.maxLat = "Must be −90 to 90";
  if (minLng !== null && (minLng < -180 || minLng > 180)) errors.minLng = "Must be −180 to 180";
  if (maxLng !== null && (maxLng < -180 || maxLng > 180)) errors.maxLng = "Must be −180 to 180";
  if (numPolygons !== null && (numPolygons < 1 || numPolygons > 100)) errors.numPolygons = "Must be 1–100";
  if (minVertices !== null && minVertices < 3) errors.minVertices = "Must be ≥ 3";
  if (maxVertices !== null && maxVertices > 10) errors.maxVertices = "Must be ≤ 10";
  if (minVertices !== null && maxVertices !== null && minVertices > maxVertices) errors.maxVertices = "Must be ≥ Min";
  if (minAreaHa !== null && minAreaHa <= 0) errors.minAreaHa = "Must be > 0";
  if (minAreaHa !== null && maxAreaHa !== null && minAreaHa > maxAreaHa) errors.maxAreaHa = "Must be ≥ Min";

  if (Object.keys(errors).length > 0) return { inputs: null, errors };
  return {
    inputs: {
      minLat: minLat!, maxLat: maxLat!, minLng: minLng!, maxLng: maxLng!,
      numPolygons: numPolygons!, minVertices: minVertices!, maxVertices: maxVertices!,
      minAreaHa: minAreaHa!, maxAreaHa: maxAreaHa!,
    },
    errors: {},
  };
}

// ─── Map helpers ──────────────────────────────────────────────────────────────

function MapBoundsUpdater({ geojson }: { geojson: FeatureCollection<Polygon> | null }) {
  const map = useMap();
  useEffect(() => {
    if (!geojson || !geojson.features.length) return;
    try {
      const bounds = L.geoJSON(geojson).getBounds();
      if (bounds.isValid()) map.fitBounds(bounds, { padding: [40, 40] });
    } catch { /* ignore */ }
  }, [geojson, map]);
  return null;
}

// ─── Sub-components ───────────────────────────────────────────────────────────

interface InputFieldProps {
  label: string;
  name: string;
  value: string;
  onChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  error?: string;
  step?: string;
  placeholder?: string;
  hint?: string;
}

function InputField({ label, name, value, onChange, error, step = "any", placeholder, hint }: InputFieldProps) {
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={name} className="text-sm font-medium text-white/70">
        {label}
        {hint && <span className="text-xs text-white/40 ml-1 font-normal">{hint}</span>}
      </label>
      <input
        id={name} name={name} type="number" step={step}
        value={value} onChange={onChange} placeholder={placeholder}
        className={`border rounded-lg px-3 py-2 text-sm bg-white/10 text-white placeholder-white/30 focus:outline-none focus:ring-2 focus:ring-blue-400 transition ${
          error ? "border-red-400/60 bg-red-500/10" : "border-white/20"
        }`}
      />
      {error && <p className="text-xs text-red-400">{error}</p>}
    </div>
  );
}

// ─── Main Component ───────────────────────────────────────────────────────────

export default function GeoJSONGenerator() {
  const [formValues, setFormValues] = useState<Record<string, string>>({
    minLat: String(DEFAULT_INPUTS.minLat),
    maxLat: String(DEFAULT_INPUTS.maxLat),
    minLng: String(DEFAULT_INPUTS.minLng),
    maxLng: String(DEFAULT_INPUTS.maxLng),
    numPolygons: String(DEFAULT_INPUTS.numPolygons),
    minVertices: String(DEFAULT_INPUTS.minVertices),
    maxVertices: String(DEFAULT_INPUTS.maxVertices),
    minAreaHa: String(DEFAULT_INPUTS.minAreaHa),
    maxAreaHa: String(DEFAULT_INPUTS.maxAreaHa),
  });

  const [errors, setErrors] = useState<ValidationErrors>({});

  // Centers list — one per polygon, starts empty (will randomize on first generate)
  const [centers, setCenters] = useState<PolygonCenter[]>(
    Array.from({ length: DEFAULT_INPUTS.numPolygons }, () => ({ lat: "", lng: "" }))
  );

  const [geojson, setGeojson] = useState<FeatureCollection<Polygon> | null>(null);
  const [geojsonString, setGeojsonString] = useState<string>("");
  const [loading, setLoading] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string>("");
  const [generatedCount, setGeneratedCount] = useState(0);
  const [discardedCount, setDiscardedCount] = useState(0);
  const layerKey = useRef(0);

  // Keep centers list in sync with numPolygons field
  const numPolygonsValue = parseInt(formValues.numPolygons) || DEFAULT_INPUTS.numPolygons;

  const handleChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const { name, value } = e.target;
    setFormValues((prev) => ({ ...prev, [name]: value }));
    setErrors((prev) => { const n = { ...prev }; delete n[name]; return n; });

    // Sync centers array length when numPolygons changes
    if (name === "numPolygons") {
      const n = Math.max(1, Math.min(100, parseInt(value) || 1));
      setCenters((prev) => {
        if (n > prev.length) {
          return [...prev, ...Array.from({ length: n - prev.length }, () => ({ lat: "", lng: "" }))];
        }
        return prev.slice(0, n);
      });
    }
  }, []);

  const handleCenterChange = useCallback((index: number, field: "lat" | "lng", value: string) => {
    setCenters((prev) => {
      const next = [...prev];
      next[index] = { ...next[index], [field]: value };
      return next;
    });
  }, []);

  const randomizeCenter = useCallback((index: number) => {
    const { inputs } = validateInputs(formValues);
    if (!inputs) return;
    const c = randomCenter(inputs);
    setCenters((prev) => {
      const next = [...prev];
      next[index] = c;
      return next;
    });
  }, [formValues]);

  const randomizeAllCenters = useCallback(() => {
    const { inputs } = validateInputs(formValues);
    if (!inputs) return;
    const n = Math.max(1, Math.min(100, parseInt(formValues.numPolygons) || 1));
    setCenters(Array.from({ length: n }, () => randomCenter(inputs)));
  }, [formValues]);

  const clearAllCenters = useCallback(() => {
    const n = Math.max(1, Math.min(100, parseInt(formValues.numPolygons) || 1));
    setCenters(Array.from({ length: n }, () => ({ lat: "", lng: "" })));
  }, [formValues.numPolygons]);

  const applyPreset = useCallback((preset: RegionPreset) => {
    setFormValues((prev) => ({
      ...prev,
      minLat: String(preset.minLat),
      maxLat: String(preset.maxLat),
      minLng: String(preset.minLng),
      maxLng: String(preset.maxLng),
    }));
    // Clear centers so they'll be randomized within the new region
    const n = Math.max(1, Math.min(100, parseInt(formValues.numPolygons) || 1));
    setCenters(Array.from({ length: n }, () => ({ lat: "", lng: "" })));
    setErrors({});
  }, [formValues.numPolygons]);

  const handleGenerate = useCallback(() => {
    const { inputs, errors: valErrors } = validateInputs(formValues);
    if (!inputs) { setErrors(valErrors); return; }
    setErrors({});
    setLoading(true);
    setStatusMsg("Generating polygons…");

    setTimeout(() => {
      try {
        const result = generatePolygons(inputs, centers);
        layerKey.current++;
        setGeojson(result.fc);
        setGeojsonString(JSON.stringify(result.fc, null, 2));
        setGeneratedCount(result.generated);
        setDiscardedCount(result.discarded);

        if (result.generated < inputs.numPolygons) {
          setStatusMsg(
            `Generated ${result.generated} of ${inputs.numPolygons} polygons. ` +
            `${result.discarded} candidates discarded (overlaps / constraints).`
          );
        } else {
          setStatusMsg(
            `${result.generated} polygon${result.generated !== 1 ? "s" : ""} generated. ` +
            `${result.discarded} candidates discarded.`
          );
        }
      } catch (err) {
        setStatusMsg("Error during generation. Check your inputs.");
        console.error(err);
      } finally {
        setLoading(false);
      }
    }, 10);
  }, [formValues, centers]);

  const handleDownload = useCallback(() => {
    if (!geojsonString) return;
    const blob = new Blob([geojsonString], { type: "application/geo+json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "polygons.geojson";
    a.click();
    URL.revokeObjectURL(url);
  }, [geojsonString]);

  const clampedNum = Math.max(1, Math.min(100, numPolygonsValue));
  const centersToShow = centers.slice(0, clampedNum);

  return (
    <div className="min-h-screen bg-gradient-to-br from-slate-900 via-blue-950 to-slate-900 text-white">
      {/* Header */}
      <header className="border-b border-white/10 bg-white/5 backdrop-blur-sm px-6 py-4">
        <div className="max-w-7xl mx-auto flex items-center gap-3">
          <div className="w-8 h-8 rounded-lg bg-blue-500 flex items-center justify-center flex-shrink-0">
            <svg viewBox="0 0 24 24" fill="none" className="w-5 h-5 text-white" stroke="currentColor" strokeWidth={2}>
              <polygon points="12,2 20,8 20,16 12,22 4,16 4,8" />
            </svg>
          </div>
          <div>
            <h1 className="text-lg font-semibold leading-none">GeoJSON Polygon Generator</h1>
            <p className="text-xs text-white/50 mt-0.5">Generate valid, non-overlapping GeoJSON polygons</p>
          </div>
        </div>
      </header>

      <div className="max-w-7xl mx-auto px-4 py-6 grid grid-cols-1 lg:grid-cols-[400px_1fr] gap-6">

        {/* ── Left Panel ── */}
        <aside className="flex flex-col" style={{ height: "calc(100vh - 80px)" }}>

          {/* Scrollable form area */}
          <div className="flex-1 overflow-y-auto flex flex-col gap-4 pb-3 pr-0.5">

          {/* Bounding Box */}
          <section className="bg-white/5 border border-white/10 rounded-2xl p-5">
            <h2 className="text-xs font-semibold text-white/50 uppercase tracking-widest mb-3">Bounding Box</h2>

            {/* Region presets */}
            <div className="mb-4">
              <p className="text-xs text-white/40 mb-2">Quick region presets — sets the bounding box to a land area:</p>
              <div className="flex flex-wrap gap-1.5">
                {REGION_PRESETS.map((preset) => (
                  <button
                    key={preset.label}
                    onClick={() => applyPreset(preset)}
                    className="text-xs px-2.5 py-1 rounded-lg bg-white/8 hover:bg-blue-600/40 border border-white/15 hover:border-blue-500/50 text-white/60 hover:text-blue-200 transition"
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <InputField label="Min Latitude" name="minLat" value={formValues.minLat} onChange={handleChange} error={errors.minLat} step="0.000001" placeholder="-90 to 90" />
              <InputField label="Max Latitude" name="maxLat" value={formValues.maxLat} onChange={handleChange} error={errors.maxLat} step="0.000001" placeholder="-90 to 90" />
              <InputField label="Min Longitude" name="minLng" value={formValues.minLng} onChange={handleChange} error={errors.minLng} step="0.000001" placeholder="-180 to 180" />
              <InputField label="Max Longitude" name="maxLng" value={formValues.maxLng} onChange={handleChange} error={errors.maxLng} step="0.000001" placeholder="-180 to 180" />
            </div>
            <p className="text-xs text-white/30 mt-3">
              Polygons with blank centers will be placed randomly within this box.
            </p>
          </section>

          {/* Polygon Settings */}
          <section className="bg-white/5 border border-white/10 rounded-2xl p-5">
            <h2 className="text-xs font-semibold text-white/50 uppercase tracking-widest mb-4">Polygon Settings</h2>
            <div className="flex flex-col gap-3">
              <InputField label="Number of Polygons" name="numPolygons" value={formValues.numPolygons} onChange={handleChange} error={errors.numPolygons} step="1" placeholder="1–100" hint="max 100" />
              <div className="grid grid-cols-2 gap-3">
                <InputField label="Min Vertices" name="minVertices" value={formValues.minVertices} onChange={handleChange} error={errors.minVertices} step="1" hint="≥ 3" />
                <InputField label="Max Vertices" name="maxVertices" value={formValues.maxVertices} onChange={handleChange} error={errors.maxVertices} step="1" hint="≤ 10" />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <InputField label="Min Area (ha)" name="minAreaHa" value={formValues.minAreaHa} onChange={handleChange} error={errors.minAreaHa} step="1000" />
                <InputField label="Max Area (ha)" name="maxAreaHa" value={formValues.maxAreaHa} onChange={handleChange} error={errors.maxAreaHa} step="1000" />
              </div>
              <div className="mt-2 text-xs text-white/30 leading-relaxed">
                <span className="text-white/50 font-medium">Size guide:</span>{" "}
                10,000 ha = 100 km² (city) · 500,000 ha = 5,000 km² (small country) · 2,000,000 ha = country-scale
              </div>
            </div>
          </section>

          {/* Polygon Centers */}
          <section className="bg-white/5 border border-white/10 rounded-2xl p-5">
            <div className="flex items-center justify-between mb-3">
              <h2 className="text-xs font-semibold text-white/50 uppercase tracking-widest">Polygon Centers</h2>
              <div className="flex gap-2">
                <button
                  onClick={randomizeAllCenters}
                  title="Randomize all centers within bounding box"
                  className="text-xs bg-blue-600/30 hover:bg-blue-600/50 border border-blue-500/30 text-blue-300 px-2.5 py-1 rounded-lg transition"
                >
                  Randomize All
                </button>
                <button
                  onClick={clearAllCenters}
                  title="Clear all centers (will use random)"
                  className="text-xs bg-white/5 hover:bg-white/10 border border-white/10 text-white/50 px-2.5 py-1 rounded-lg transition"
                >
                  Clear All
                </button>
              </div>
            </div>
            <p className="text-xs text-white/30 mb-4">
              Set a center for each polygon, or leave blank to place randomly within the bounding box.
            </p>
            <div className="flex flex-col gap-2 max-h-80 overflow-y-auto pr-1">
              {centersToShow.map((center, i) => (
                <div key={i} className="flex items-center gap-2">
                  {/* Color chip + label */}
                  <div className="flex items-center gap-1.5 flex-shrink-0 w-12">
                    <span
                      className="w-3 h-3 rounded-sm flex-shrink-0"
                      style={{ backgroundColor: POLYGON_COLORS[i % POLYGON_COLORS.length] }}
                    />
                    <span className="text-xs text-white/40 font-mono">#{i + 1}</span>
                  </div>

                  {/* Lat input */}
                  <input
                    type="number"
                    step="0.000001"
                    placeholder="Lat"
                    value={center.lat}
                    onChange={(e) => handleCenterChange(i, "lat", e.target.value)}
                    className="flex-1 min-w-0 border border-white/15 rounded-lg px-2 py-1.5 text-xs bg-white/8 text-white placeholder-white/25 focus:outline-none focus:ring-1 focus:ring-blue-400"
                  />

                  {/* Lng input */}
                  <input
                    type="number"
                    step="0.000001"
                    placeholder="Lng"
                    value={center.lng}
                    onChange={(e) => handleCenterChange(i, "lng", e.target.value)}
                    className="flex-1 min-w-0 border border-white/15 rounded-lg px-2 py-1.5 text-xs bg-white/8 text-white placeholder-white/25 focus:outline-none focus:ring-1 focus:ring-blue-400"
                  />

                  {/* Randomize single */}
                  <button
                    onClick={() => randomizeCenter(i)}
                    title="Randomize this center"
                    className="flex-shrink-0 w-7 h-7 flex items-center justify-center rounded-lg bg-white/5 hover:bg-blue-600/30 border border-white/10 text-white/40 hover:text-blue-300 transition text-base"
                  >
                    ⟳
                  </button>
                </div>
              ))}
            </div>
          </section>

          {/* Generated polygon details */}
          {geojson && geojson.features.length > 0 && (
            <div className="bg-white/5 border border-white/10 rounded-2xl p-4">
              <h3 className="text-xs font-semibold text-white/40 uppercase tracking-widest mb-3">Results</h3>
              <div className="flex flex-col gap-1.5 max-h-44 overflow-y-auto pr-1">
                {geojson.features.map((f, i) => (
                  <div key={i} className="flex items-center gap-2 text-xs">
                    <span
                      className="w-3 h-3 rounded-sm flex-shrink-0"
                      style={{ backgroundColor: POLYGON_COLORS[i % POLYGON_COLORS.length] }}
                    />
                    <span className="text-white/60 font-mono">
                      #{i + 1}
                    </span>
                    <span className="text-white/40">·</span>
                    <span className="text-white/60">{f.properties?.vertices} verts</span>
                    <span className="text-white/40">·</span>
                    <span className="text-white/60">{Number(f.properties?.area_ha).toLocaleString(undefined, { maximumFractionDigits: 0 })} ha</span>
                    <span className="text-white/40 ml-auto font-mono text-[10px]">
                      {f.properties?.center_lat}, {f.properties?.center_lng}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          </div>{/* end scrollable area */}

          {/* ── Sticky action bar — always visible ── */}
          <div className="pt-3 border-t border-white/10 flex flex-col gap-2 flex-shrink-0">
            <div className="flex gap-2">
              <button
                onClick={handleGenerate}
                disabled={loading}
                className="flex-1 bg-blue-600 hover:bg-blue-500 disabled:bg-blue-800 disabled:cursor-not-allowed text-white font-semibold py-3 rounded-xl transition-all flex items-center justify-center gap-2 text-sm"
              >
                {loading ? (
                  <>
                    <svg className="animate-spin w-4 h-4" viewBox="0 0 24 24" fill="none">
                      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.4 0 0 5.4 0 12h4z" />
                    </svg>
                    Generating…
                  </>
                ) : (
                  "Generate GeoJSON"
                )}
              </button>
              <button
                onClick={handleDownload}
                disabled={!geojsonString}
                title={geojsonString ? "Download polygons.geojson" : "Generate polygons first"}
                className="flex-1 bg-white/10 hover:bg-white/20 disabled:opacity-30 disabled:cursor-not-allowed text-white font-medium py-3 rounded-xl transition-all text-sm border border-white/10"
              >
                Download .geojson
              </button>
            </div>

            {statusMsg && (
              <div className={`rounded-xl px-3 py-2 text-sm border ${
                generatedCount < clampedNum && generatedCount > 0
                  ? "bg-yellow-500/10 border-yellow-500/30 text-yellow-300"
                  : generatedCount === 0 && statusMsg
                  ? "bg-red-500/10 border-red-500/30 text-red-300"
                  : "bg-green-500/10 border-green-500/30 text-green-300"
              }`}>
                {statusMsg}
              </div>
            )}
          </div>

        </aside>

        {/* ── Right Panel ── */}
        <div className="flex flex-col gap-4">
          {/* Map */}
          <div className="bg-white/5 border border-white/10 rounded-2xl overflow-hidden relative" style={{ height: "420px" }}>
            <MapContainer
              center={[0, 0]}
              zoom={3}
              style={{ width: "100%", height: "100%" }}
              scrollWheelZoom
            >
              <TileLayer
                attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
                url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
              />
              {geojson && (
                <GeoJSONLayer
                  key={layerKey.current}
                  data={geojson as GeoJSON.FeatureCollection}
                  style={(feature) => {
                    const idx = geojson.features.findIndex((f) => f === feature);
                    const color = POLYGON_COLORS[(idx >= 0 ? idx : 0) % POLYGON_COLORS.length];
                    return { color, weight: 2, opacity: 0.9, fillColor: color, fillOpacity: 0.3 };
                  }}
                />
              )}
              <MapBoundsUpdater geojson={geojson} />
            </MapContainer>
            {!geojson && (
              <div className="absolute inset-0 flex items-center justify-center pointer-events-none z-10">
                <p className="text-white/30 text-sm bg-slate-900/60 rounded-lg px-4 py-2">
                  Generate polygons to see them on the map
                </p>
              </div>
            )}
          </div>

          {/* GeoJSON Output */}
          <div className="bg-white/5 border border-white/10 rounded-2xl flex flex-col flex-1">
            <div className="flex items-center justify-between px-5 py-3 border-b border-white/10">
              <h2 className="text-sm font-semibold text-white/80">GeoJSON Output</h2>
              {geojsonString && (
                <span className="text-xs text-white/30">{geojsonString.length.toLocaleString()} chars</span>
              )}
            </div>
            <pre className="text-xs text-green-300/80 font-mono overflow-auto p-4 leading-relaxed" style={{ maxHeight: "340px" }}>
              {geojsonString || (
                <span className="text-white/20">{`{\n  "type": "FeatureCollection",\n  "features": []\n}`}</span>
              )}
            </pre>
          </div>
        </div>
      </div>
    </div>
  );
}
