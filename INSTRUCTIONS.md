# GeoJSON Polygon Generator — User Guide

## What It Does

This tool generates a valid GeoJSON file containing randomly shaped, non-overlapping polygons based on your input parameters. You can control the geographic area, number of polygons, their size, shape complexity, and exact placement. The output can be previewed on a live map and downloaded as a `.geojson` file.

---

## The Interface

### Bounding Box

Defines the geographic region where polygons will be placed **if no manual center is set**.

| Field | Description | Valid Range |
|---|---|---|
| Min Latitude | Southern boundary | −90 to 90 |
| Max Latitude | Northern boundary | −90 to 90 |
| Min Longitude | Western boundary | −180 to 180 |
| Max Longitude | Eastern boundary | −180 to 180 |

**Tip:** For a region roughly covering Western Europe, try Lat 36–71, Lng −10–40.

---

### Polygon Settings

| Field | Description | Notes |
|---|---|---|
| Number of Polygons | How many polygons to generate | 1–100 |
| Min Vertices | Fewest corners per polygon | Must be ≥ 3 |
| Max Vertices | Most corners per polygon | Must be ≤ 10 |
| Min Area (ha) | Smallest allowed polygon | In hectares |
| Max Area (ha) | Largest allowed polygon | In hectares |

**Area reference:**
- 100 ha ≈ 1 km² (small farm)
- 5,000 ha ≈ 50 km² (small town territory)
- 20,000 ha ≈ 200 km² (large district)
- 100,000 ha ≈ 1,000 km² (small country region)

---

### Polygon Centers

This section gives you control over **where each polygon is placed**.

Each row corresponds to one polygon (color-coded to match the map). You can:

| Action | How |
|---|---|
| **Type a center manually** | Enter a Latitude and Longitude in the fields for that polygon |
| **Randomize one polygon** | Click the ⟳ button on that row — places it randomly within your bounding box |
| **Randomize all** | Click **Randomize All** — fills every center with a random coordinate inside the bounding box |
| **Clear all** | Click **Clear All** — blanks every center so all polygons fall back to fully random placement |

**If a center is left blank**, the polygon will be placed at a random location inside the bounding box.

**If you type a center manually**, the polygon will be built around that exact point, regardless of the bounding box. This lets you place polygons anywhere in the world.

---

## Buttons

| Button | Action |
|---|---|
| **Generate GeoJSON** | Runs the generation algorithm and displays results on the map and in the output panel |
| **Download .geojson** | Saves the generated GeoJSON as `polygons.geojson` to your computer |

---

## The Map

- Polygons appear color-coded after generation
- The map automatically zooms to fit all generated polygons
- You can pan and zoom the map freely with mouse/touch
- Attribution: OpenStreetMap

---

## The GeoJSON Output Panel

Displays the raw GeoJSON text. Each polygon feature includes:

```json
{
  "type": "Feature",
  "geometry": { "type": "Polygon", "coordinates": [...] },
  "properties": {
    "id": 1,
    "area_ha": 8432.5,
    "vertices": 6,
    "center_lat": 12.3456,
    "center_lng": -4.5678
  }
}
```

---

## GeoJSON Guarantees

Every generated polygon is guaranteed to:

- Be a valid simple polygon (no self-intersections)
- Be self-closing (first and last coordinate identical)
- Not overlap with any other generated polygon
- Not be contained inside another polygon
- Follow the GeoJSON winding order standard (counterclockwise)
- Have all coordinates rounded to ≤ 6 decimal places

If a polygon candidate fails any of these checks, it is discarded and regenerated. The status bar shows how many were accepted vs. discarded.

---

## Tips

- **Not enough polygons generated?** Your area constraints may be too tight relative to the bounding box. Try a larger bounding box, smaller area range, or fewer polygons.
- **Polygons too small to see on the map?** Increase Min/Max Area (ha). Try 5,000–20,000 for country-scale visibility.
- **Want precise placement?** Use Randomize All first to get approximate positions, then fine-tune the Lat/Lng values manually.
- **Mixing placement modes?** You can leave some centers blank (random) and fill others manually — both modes work together.

---

## Quick Start Example

To generate 3 large polygons over Central Africa:

1. Bounding Box: Lat −5 to 15, Lng 10 to 35
2. Number of Polygons: 3
3. Min Vertices: 5, Max Vertices: 8
4. Min Area: 8000 ha, Max Area: 25000 ha
5. Click **Randomize All** in Polygon Centers (or leave blank)
6. Click **Generate GeoJSON**
7. Click **Download .geojson**
