# India space assets

Ground infrastructure of the Indian space programme — ISRO launch pads, space
centres, and the tracking/control network — as a bundled GeoJSON Lines point
set. Rendered by the `india-space-assets` layer.

## Why it is bundled

The layer is the ground half of the app's India section; the orbital half is the
ISRO satellite class in `src/data/indiaSatellites.js`. Unlike the satellite
half, this data does not change on a timescale that justifies a live feed — a
space centre is where it was last year — so it is checked in. That also makes it
one of the layers that works with **zero API keys and zero network**, which is
the point: a keyless deployment still has an India section.

## Fields

| Field | Meaning |
|---|---|
| `name` | Facility name, as the label renders it |
| `operator` | Always `ISRO` in this set |
| `kind` | `launch`, `centre`, or `tracking` |
| `role` | One-line description shown on the click card |

## Coordinate precision

Coordinates are **facility-centroid approximations at roughly 0.01° (~1 km)**,
which is the resolution this layer is actually read at — a marker on a globe,
clamped to ground. The two Sriharikota launch pads are placed to the structure
because the pads are the one thing here anyone would fly the camera down to.

These are not survey coordinates. If you need metre-accurate positions, replace
this file — the layer reads any GeoJSONL point set with the fields above and
does not care where it came from.
