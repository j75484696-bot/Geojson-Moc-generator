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

interface ValidationErrors {
  [key: string]: string;
}

// ─── Constants ────────────────────────────────────────────────────────────────

const MAX_RETRIES = 200;
const HA_TO_M2 = 10000;

const DEFAULT_INPUTS: GeneratorInputs = {
  minLat: -10,
  maxLat: 10,
  minLng: -10,
  maxLng: 10,
  numPolygons: 5,
  minVertices: 4,
  maxVertices: 7,
  minAreaHa: 50,
  maxAreaHa: 200,
};

// ─── Leaflet Icon Fix ─────────────────────────────────────────────────────────

delete (L.Icon.Default.prototype as Record<string, unknown>)._getIconUrl;
L.Icon.Default.mergeOptions({
  iconRetinaUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon-2x.png",
  iconUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon.png",
  shadowUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-shadow.png",
});

// ─── Polygon Generation Logic ─────────────────────────────────────────────────

/**
 * Round a coordinate value to max 6 decimal places.
 */
function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

/**
 * Generate a random number in [min, max].
 */
function randBetween(min: number, max: number): number {
  return min + Math.random() * (max - min);
}

/**
 * Generate a single random polygon as a GeoJSON Feature<Polygon>.
 * Uses star-shaped approach: sample random angles sorted CCW around a center,
 * scale radii to meet area constraints.
 */
function generatePolygon(
  inputs: GeneratorInputs,
  centerLat: number,
  centerLng: number,
  targetAreaM2: number,
  vertexCount: number
): Feature<Polygon> | null {
  // Approximate degrees per meter at this latitude
  const mPerDegLat = 111320;
  const mPerDegLng = 111320 * Math.cos((centerLat * Math.PI) / 180);

  // Estimate a base radius (in degrees) from target area
  const baseRadiusM = Math.sqrt(targetAreaM2 / Math.PI);
  const baseRadiusLat = baseRadiusM / mPerDegLat;
  const baseRadiusLng = baseRadiusM / mPerDegLng;

  // Generate angles (sorted CCW to avoid self-intersection)
  const angles: number[] = [];
  for (let i = 0; i < vertexCount; i++) {
    angles.push(Math.random() * 2 * Math.PI);
  }
  angles.sort((a, b) => a - b);

  // Build initial coordinates with small random radius variation
  const coords: Position[] = angles.map((angle) => {
    const radiusFactor = 0.6 + Math.random() * 0.8;
    const lat = round6(centerLat + Math.sin(angle) * baseRadiusLat * radiusFactor);
    const lng = round6(centerLng + Math.cos(angle) * baseRadiusLng * radiusFactor);
    return [lng, lat];
  });

  // Close polygon (GeoJSON requires first == last)
  coords.push([...coords[0]]);

  const feature = turf.polygon([coords]);

  // Calculate actual area and scale to match target
  const actualAreaM2 = turf.area(feature);
  if (actualAreaM2 === 0) return null;

  const scaleFactor = Math.sqrt(targetAreaM2 / actualAreaM2);

  // Re-scale all points around the center
  const scaledCoords: Position[] = coords.slice(0, -1).map((c) => {
    const dLng = (c[0] - centerLng) * scaleFactor;
    const dLat = (c[1] - centerLat) * scaleFactor;
    return [round6(centerLng + dLng), round6(centerLat + dLat)];
  });
  scaledCoords.push([...scaledCoords[0]]);

  return turf.polygon([scaledCoords]);
}

/**
 * Validate and build inputs from form strings. Returns errors if any.
 */
function validateInputs(
  raw: Record<string, string>
): { inputs: GeneratorInputs | null; errors: ValidationErrors } {
  const errors: ValidationErrors = {};
  const parse = (key: string, label: string, isInt = false): number | null => {
    const v = parseFloat(raw[key]);
    if (isNaN(v)) {
      errors[key] = `${label} must be a number`;
      return null;
    }
    if (isInt && !Number.isInteger(Number(raw[key]))) {
      errors[key] = `${label} must be a whole number`;
      return null;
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

  if (minLat !== null && maxLat !== null && minLat >= maxLat)
    errors.maxLat = "Max Latitude must be greater than Min Latitude";
  if (minLng !== null && maxLng !== null && minLng >= maxLng)
    errors.maxLng = "Max Longitude must be greater than Min Longitude";
  if (minLat !== null && (minLat < -90 || minLat > 90))
    errors.minLat = "Latitude must be between -90 and 90";
  if (maxLat !== null && (maxLat < -90 || maxLat > 90))
    errors.maxLat = "Latitude must be between -90 and 90";
  if (minLng !== null && (minLng < -180 || minLng > 180))
    errors.minLng = "Longitude must be between -180 and 180";
  if (maxLng !== null && (maxLng < -180 || maxLng > 180))
    errors.maxLng = "Longitude must be between -180 and 180";
  if (numPolygons !== null && (numPolygons < 1 || numPolygons > 100))
    errors.numPolygons = "Number of polygons must be between 1 and 100";
  if (minVertices !== null && minVertices < 3)
    errors.minVertices = "Min vertices must be at least 3";
  if (maxVertices !== null && maxVertices > 10)
    errors.maxVertices = "Max vertices must be at most 10";
  if (minVertices !== null && maxVertices !== null && minVertices > maxVertices)
    errors.maxVertices = "Max vertices must be >= Min vertices";
  if (minAreaHa !== null && minAreaHa <= 0)
    errors.minAreaHa = "Min area must be > 0";
  if (minAreaHa !== null && maxAreaHa !== null && minAreaHa > maxAreaHa)
    errors.maxAreaHa = "Max area must be >= Min area";

  if (Object.keys(errors).length > 0) return { inputs: null, errors };

  return {
    inputs: {
      minLat: minLat!,
      maxLat: maxLat!,
      minLng: minLng!,
      maxLng: maxLng!,
      numPolygons: numPolygons!,
      minVertices: minVertices!,
      maxVertices: maxVertices!,
      minAreaHa: minAreaHa!,
      maxAreaHa: maxAreaHa!,
    },
    errors: {},
  };
}

/**
 * Check if two GeoJSON polygons overlap or one contains the other.
 */
function polygonsConflict(
  a: Feature<Polygon>,
  b: Feature<Polygon>
): boolean {
  try {
    const intersection = turf.intersect(turf.featureCollection([a, b]));
    if (intersection) return true;
    // Also check containment
    if (turf.booleanContains(a, b) || turf.booleanContains(b, a)) return true;
    return false;
  } catch {
    return false;
  }
}

/**
 * Ensure polygon follows CCW winding (GeoJSON standard).
 */
function ensureCCW(feature: Feature<Polygon>): Feature<Polygon> {
  return turf.rewind(feature, { reverse: false }) as Feature<Polygon>;
}

/**
 * Generate a full FeatureCollection of non-overlapping polygons.
 */
function generatePolygons(inputs: GeneratorInputs): {
  fc: FeatureCollection<Polygon>;
  generated: number;
  discarded: number;
} {
  const accepted: Feature<Polygon>[] = [];
  let discarded = 0;
  let attempts = 0;

  while (accepted.length < inputs.numPolygons && attempts < MAX_RETRIES) {
    attempts++;

    // Pick random center within bounding box (with margin)
    const centerLat = randBetween(inputs.minLat, inputs.maxLat);
    const centerLng = randBetween(inputs.minLng, inputs.maxLng);

    // Random vertex count and area
    const vertexCount =
      Math.floor(randBetween(inputs.minVertices, inputs.maxVertices + 1)) ||
      inputs.minVertices;
    const targetAreaM2 = randBetween(
      inputs.minAreaHa * HA_TO_M2,
      inputs.maxAreaHa * HA_TO_M2
    );

    const poly = generatePolygon(
      inputs,
      centerLat,
      centerLng,
      targetAreaM2,
      vertexCount
    );

    if (!poly) {
      discarded++;
      continue;
    }

    // Validate: all coordinates within bounding box
    const coords = poly.geometry.coordinates[0];
    const outOfBounds = coords.some(
      (c) =>
        c[1] < inputs.minLat ||
        c[1] > inputs.maxLat ||
        c[0] < inputs.minLng ||
        c[0] > inputs.maxLng
    );
    if (outOfBounds) {
      discarded++;
      continue;
    }

    // Validate: area within range
    const areaM2 = turf.area(poly);
    const areaHa = areaM2 / HA_TO_M2;
    if (areaHa < inputs.minAreaHa || areaHa > inputs.maxAreaHa) {
      discarded++;
      continue;
    }

    // Validate: no overlap/containment with accepted polygons
    let conflicts = false;
    for (const existing of accepted) {
      if (polygonsConflict(poly, existing)) {
        conflicts = true;
        break;
      }
    }
    if (conflicts) {
      discarded++;
      continue;
    }

    // Ensure CCW winding order
    const ccwPoly = ensureCCW(poly);
    accepted.push(ccwPoly);
  }

  const fc: FeatureCollection<Polygon> = {
    type: "FeatureCollection",
    features: accepted.map((f, i) => ({
      ...f,
      properties: {
        id: i + 1,
        area_ha: round6(turf.area(f) / HA_TO_M2),
        vertices: f.geometry.coordinates[0].length - 1,
      },
    })),
  };

  return { fc, generated: accepted.length, discarded };
}

// ─── Map Bounds Updater ───────────────────────────────────────────────────────

function MapBoundsUpdater({ geojson }: { geojson: FeatureCollection<Polygon> | null }) {
  const map = useMap();

  useEffect(() => {
    if (!geojson || geojson.features.length === 0) return;
    try {
      const bounds = L.geoJSON(geojson).getBounds();
      if (bounds.isValid()) {
        map.fitBounds(bounds, { padding: [40, 40] });
      }
    } catch {
      // ignore
    }
  }, [geojson, map]);

  return null;
}

// ─── GeoJSON Feature Styling ─────────────────────────────────────────────────

const POLYGON_COLORS = [
  "#2563eb", "#16a34a", "#dc2626", "#d97706", "#9333ea",
  "#0891b2", "#be185d", "#15803d", "#b45309", "#4338ca",
];

function polygonStyle(feature: Feature | undefined, index: number) {
  const color = POLYGON_COLORS[index % POLYGON_COLORS.length];
  return {
    color,
    weight: 2,
    opacity: 0.9,
    fillColor: color,
    fillOpacity: 0.25,
  };
}

// ─── Input Field ─────────────────────────────────────────────────────────────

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

function InputField({
  label,
  name,
  value,
  onChange,
  error,
  step = "any",
  placeholder,
  hint,
}: InputFieldProps) {
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={name} className="text-sm font-medium text-gray-700">
        {label}
        {hint && <span className="text-xs text-gray-400 ml-1 font-normal">{hint}</span>}
      </label>
      <input
        id={name}
        name={name}
        type="number"
        step={step}
        value={value}
        onChange={onChange}
        placeholder={placeholder}
        className={`border rounded-lg px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 transition ${
          error ? "border-red-400 bg-red-50" : "border-gray-300"
        }`}
      />
      {error && <p className="text-xs text-red-500">{error}</p>}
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
  const [geojson, setGeojson] = useState<FeatureCollection<Polygon> | null>(null);
  const [geojsonString, setGeojsonString] = useState<string>("");
  const [loading, setLoading] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string>("");
  const [generated, setGenerated] = useState<number>(0);
  const [discarded, setDiscarded] = useState<number>(0);
  const geojsonLayerKey = useRef(0);

  const handleChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    setFormValues((prev) => ({ ...prev, [e.target.name]: e.target.value }));
    setErrors((prev) => {
      const next = { ...prev };
      delete next[e.target.name];
      return next;
    });
  }, []);

  const handleGenerate = useCallback(() => {
    const { inputs, errors: valErrors } = validateInputs(formValues);
    if (!inputs) {
      setErrors(valErrors);
      return;
    }
    setErrors({});
    setLoading(true);
    setStatusMsg("Generating polygons...");

    // Run in next tick to allow loading UI to render
    setTimeout(() => {
      try {
        const result = generatePolygons(inputs);
        const formatted = JSON.stringify(result.fc, null, 2);
        geojsonLayerKey.current++;
        setGeojson(result.fc);
        setGeojsonString(formatted);
        setGenerated(result.generated);
        setDiscarded(result.discarded);

        if (result.generated < inputs.numPolygons) {
          setStatusMsg(
            `Generated ${result.generated} of ${inputs.numPolygons} requested polygons after ${MAX_RETRIES} attempts. ${result.discarded} polygons were discarded (constraints or overlaps).`
          );
        } else {
          setStatusMsg(
            `Successfully generated ${result.generated} polygon${result.generated !== 1 ? "s" : ""}. ${result.discarded} candidates discarded.`
          );
        }
      } catch (err) {
        setStatusMsg("An error occurred during generation. Please check your inputs.");
        console.error(err);
      } finally {
        setLoading(false);
      }
    }, 10);
  }, [formValues]);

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

  return (
    <div className="min-h-screen bg-gradient-to-br from-slate-900 via-blue-950 to-slate-900 text-white">
      {/* Header */}
      <header className="border-b border-white/10 bg-white/5 backdrop-blur px-6 py-4">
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

      <div className="max-w-7xl mx-auto px-4 py-6 grid grid-cols-1 lg:grid-cols-[380px_1fr] gap-6">

        {/* ── Left Panel: Inputs ── */}
        <aside className="flex flex-col gap-4">

          {/* Bounding Box */}
          <section className="bg-white/5 border border-white/10 rounded-2xl p-5">
            <h2 className="text-sm font-semibold text-white/80 uppercase tracking-wider mb-4">Bounding Box</h2>
            <div className="grid grid-cols-2 gap-3">
              <div className="[&_label]:text-white/70 [&_input]:bg-white/10 [&_input]:border-white/20 [&_input]:text-white [&_input]:placeholder-white/30 [&_input:focus]:ring-blue-400">
                <InputField label="Min Latitude" name="minLat" value={formValues.minLat} onChange={handleChange} error={errors.minLat} step="0.000001" placeholder="-90 to 90" />
              </div>
              <div className="[&_label]:text-white/70 [&_input]:bg-white/10 [&_input]:border-white/20 [&_input]:text-white [&_input]:placeholder-white/30 [&_input:focus]:ring-blue-400">
                <InputField label="Max Latitude" name="maxLat" value={formValues.maxLat} onChange={handleChange} error={errors.maxLat} step="0.000001" placeholder="-90 to 90" />
              </div>
              <div className="[&_label]:text-white/70 [&_input]:bg-white/10 [&_input]:border-white/20 [&_input]:text-white [&_input]:placeholder-white/30 [&_input:focus]:ring-blue-400">
                <InputField label="Min Longitude" name="minLng" value={formValues.minLng} onChange={handleChange} error={errors.minLng} step="0.000001" placeholder="-180 to 180" />
              </div>
              <div className="[&_label]:text-white/70 [&_input]:bg-white/10 [&_input]:border-white/20 [&_input]:text-white [&_input]:placeholder-white/30 [&_input:focus]:ring-blue-400">
                <InputField label="Max Longitude" name="maxLng" value={formValues.maxLng} onChange={handleChange} error={errors.maxLng} step="0.000001" placeholder="-180 to 180" />
              </div>
            </div>
          </section>

          {/* Polygon Settings */}
          <section className="bg-white/5 border border-white/10 rounded-2xl p-5">
            <h2 className="text-sm font-semibold text-white/80 uppercase tracking-wider mb-4">Polygon Settings</h2>
            <div className="flex flex-col gap-3">
              <div className="[&_label]:text-white/70 [&_input]:bg-white/10 [&_input]:border-white/20 [&_input]:text-white [&_input]:placeholder-white/30 [&_input:focus]:ring-blue-400">
                <InputField label="Number of Polygons" name="numPolygons" value={formValues.numPolygons} onChange={handleChange} error={errors.numPolygons} step="1" placeholder="1–100" hint="max 100" />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="[&_label]:text-white/70 [&_input]:bg-white/10 [&_input]:border-white/20 [&_input]:text-white [&_input]:placeholder-white/30 [&_input:focus]:ring-blue-400">
                  <InputField label="Min Vertices" name="minVertices" value={formValues.minVertices} onChange={handleChange} error={errors.minVertices} step="1" hint="≥ 3" />
                </div>
                <div className="[&_label]:text-white/70 [&_input]:bg-white/10 [&_input]:border-white/20 [&_input]:text-white [&_input]:placeholder-white/30 [&_input:focus]:ring-blue-400">
                  <InputField label="Max Vertices" name="maxVertices" value={formValues.maxVertices} onChange={handleChange} error={errors.maxVertices} step="1" hint="≤ 10" />
                </div>
              </div>
            </div>
          </section>

          {/* Area Constraints */}
          <section className="bg-white/5 border border-white/10 rounded-2xl p-5">
            <h2 className="text-sm font-semibold text-white/80 uppercase tracking-wider mb-4">Area Constraints</h2>
            <div className="grid grid-cols-2 gap-3">
              <div className="[&_label]:text-white/70 [&_input]:bg-white/10 [&_input]:border-white/20 [&_input]:text-white [&_input]:placeholder-white/30 [&_input:focus]:ring-blue-400">
                <InputField label="Min Area (ha)" name="minAreaHa" value={formValues.minAreaHa} onChange={handleChange} error={errors.minAreaHa} step="0.1" />
              </div>
              <div className="[&_label]:text-white/70 [&_input]:bg-white/10 [&_input]:border-white/20 [&_input]:text-white [&_input]:placeholder-white/30 [&_input:focus]:ring-blue-400">
                <InputField label="Max Area (ha)" name="maxAreaHa" value={formValues.maxAreaHa} onChange={handleChange} error={errors.maxAreaHa} step="0.1" />
              </div>
            </div>
          </section>

          {/* Actions */}
          <div className="flex flex-col gap-2">
            <button
              onClick={handleGenerate}
              disabled={loading}
              className="w-full bg-blue-600 hover:bg-blue-500 disabled:bg-blue-800 disabled:cursor-not-allowed text-white font-semibold py-3 rounded-xl transition-all flex items-center justify-center gap-2 text-sm"
            >
              {loading ? (
                <>
                  <svg className="animate-spin w-4 h-4" viewBox="0 0 24 24" fill="none">
                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.4 0 0 5.4 0 12h4z" />
                  </svg>
                  Generating...
                </>
              ) : (
                "Generate GeoJSON"
              )}
            </button>
            <button
              onClick={handleDownload}
              disabled={!geojsonString}
              className="w-full bg-white/10 hover:bg-white/20 disabled:opacity-30 disabled:cursor-not-allowed text-white font-medium py-3 rounded-xl transition-all text-sm border border-white/10"
            >
              Download .geojson
            </button>
          </div>

          {/* Status */}
          {statusMsg && (
            <div className={`rounded-xl p-3 text-sm border ${
              generated < parseInt(formValues.numPolygons) && generated > 0
                ? "bg-yellow-500/10 border-yellow-500/30 text-yellow-300"
                : generated === 0 && statusMsg.includes("error")
                ? "bg-red-500/10 border-red-500/30 text-red-300"
                : "bg-green-500/10 border-green-500/30 text-green-300"
            }`}>
              {statusMsg}
            </div>
          )}

          {/* Stats */}
          {geojson && geojson.features.length > 0 && (
            <div className="bg-white/5 border border-white/10 rounded-2xl p-4">
              <h3 className="text-xs font-semibold text-white/50 uppercase tracking-wider mb-3">Polygon Details</h3>
              <div className="flex flex-col gap-1.5 max-h-48 overflow-y-auto pr-1">
                {geojson.features.map((f, i) => (
                  <div key={i} className="flex items-center gap-2 text-xs">
                    <span
                      className="w-3 h-3 rounded-sm flex-shrink-0"
                      style={{ backgroundColor: POLYGON_COLORS[i % POLYGON_COLORS.length] }}
                    />
                    <span className="text-white/60">
                      #{i + 1} — {f.properties?.vertices} vertices — {Number(f.properties?.area_ha).toFixed(2)} ha
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </aside>

        {/* ── Right Panel: Map + JSON ── */}
        <div className="flex flex-col gap-4">

          {/* Map */}
          <div className="bg-white/5 border border-white/10 rounded-2xl overflow-hidden" style={{ height: "400px" }}>
            {typeof window !== "undefined" && (
              <MapContainer
                center={[0, 0]}
                zoom={3}
                style={{ width: "100%", height: "100%" }}
                scrollWheelZoom={true}
              >
                <TileLayer
                  attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
                  url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
                />
                {geojson && (
                  <GeoJSONLayer
                    key={geojsonLayerKey.current}
                    data={geojson as GeoJSON.FeatureCollection}
                    style={(feature) => {
                      const idx = geojson.features.findIndex((f) => f === feature);
                      return polygonStyle(feature, idx >= 0 ? idx : 0);
                    }}
                  />
                )}
                <MapBoundsUpdater geojson={geojson} />
              </MapContainer>
            )}
            {!geojson && (
              <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
                <p className="text-white/30 text-sm">Generate polygons to see them on the map</p>
              </div>
            )}
          </div>

          {/* GeoJSON Output */}
          <div className="bg-white/5 border border-white/10 rounded-2xl flex flex-col flex-1">
            <div className="flex items-center justify-between px-5 py-3 border-b border-white/10">
              <h2 className="text-sm font-semibold text-white/80">GeoJSON Output</h2>
              {geojsonString && (
                <span className="text-xs text-white/40">{geojsonString.length.toLocaleString()} chars</span>
              )}
            </div>
            <pre className="text-xs text-green-300/80 font-mono overflow-auto p-4 flex-1 leading-relaxed" style={{ maxHeight: "380px" }}>
              {geojsonString || (
                <span className="text-white/20">
                  {`{\n  "type": "FeatureCollection",\n  "features": []\n}`}
                </span>
              )}
            </pre>
          </div>
        </div>
      </div>
    </div>
  );
}
