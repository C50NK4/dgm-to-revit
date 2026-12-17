# DGM → Revit Toposolid

A small browser tool that turns GeoTIFF terrain (for example the German 1 m DGM1 tiles from [OpenGeodata.NRW](https://www.opengeodata.nrw.de/produkte/geobasis/hm/dgm1_tiff/dgm1_tiff/)) into X,Y,Z points files that Revit's **Toposolid → Create from Import → Specify Points File** actually accepts.

Everything runs client-side. Terrain files are read in the browser and never uploaded anywhere.

## What it does

- Opens one or more GeoTIFF tiles (adjacent tiles are merged) and shows a shaded height map with the height under the cursor.
- Crop by drawing on the map or by typing easting/northing limits (or a centre point plus size).
- Resample to a point spacing (default 1 m). Points snap to DGM cell centres, so the heights are exact DGM values, not interpolated ones.
- Optional detail area: a finer spacing around the building and a coarser one elsewhere, all in one file.
- Keeps each file under Revit's 10,000-point limit. Larger areas are split into tiles (ZIP) that share their edges.
- Writes local coordinates and gives the matching **Specify Coordinates at Point** values.
- **Check / repair**: open a CSV that Revit rejected. The tool explains why and can write a fixed copy.

## The points-file format Revit wants

| Rule | Why |
|---|---|
| `X,Y,Z` per line, X = Easting, Y = Northing | Revit takes the first three numbers on a line as X, Y and Z. A point-number column or Northing-first order breaks it. |
| Comma separator, decimal point | Excel with German regional settings writes `;` and `85,32`, and Revit then reports "No points were found". |
| No header line, no BOM | Only numbers. |
| Local coordinates (shifted near 0,0) | Revit is only accurate within about 32 km (20 miles) of its internal origin. UTM values are hundreds of km away. |
| ≤ 10,000 points per file | Toposolid import thins larger files down to 10,000 points. |
| Metres | Choose *Meters* in the Format dialog when importing. |

Then georeference once per project: Manage → Coordinates → **Specify Coordinates at Point**. Click the internal origin and enter the origin shift shown by the tool (N/S, E/W, elevation).

## Project layout

```
public/            static site (deployed as-is, no build step)
  index.html
  style.css
  core.js          GeoTIFF reader (none/LZW/Deflate/PackBits, predictors 2 & 3), resampling,
                   tiling, CSV + ZIP writers, CSV checker (pure functions, no DOM)
  app.js           UI: map, drawing, export
  _headers         security headers (strict CSP) for Cloudflare
  404.html
tests/             node:test suite for core.js
wrangler.jsonc     Cloudflare Workers static-assets config
```

No dependencies and no build. Opening `public/index.html` directly from disk also works, so the `public/` folder can be copied to an offline machine.

## Develop

```bash
npm test                                   # core tests (Node ≥ 20)
DGM_TIF=/path/to/dgm1_….tif npm test       # also check a real NRW tile (LZW path)
npm run dev                                # local server via wrangler (applies _headers)
```

Any static server works for quick checks too, e.g. `python3 -m http.server -d public`.

## Deploy to Cloudflare

**Option A: Workers (Cloudflare's recommended setup for new static sites)**

- From your machine: `npx wrangler login`, then `npm run deploy`. The site is published at `https://dgm-to-revit.<your-subdomain>.workers.dev`.
- Or from Git: Cloudflare dashboard → Workers & Pages → Create → Import a repository. Leave the build command empty and use the deploy command `npx wrangler deploy`.

**Option B: Pages**

Dashboard → Workers & Pages → Create → Pages → Connect to Git. Use framework preset *None*, an empty build command and build output directory `public`.

`public/_headers` applies on both. A custom domain can be added under the project's *Domains & Routes* (Workers) or *Custom domains* (Pages).

## Data note

The tool doesn't ship any terrain data. NRW DGM1 tiles are published under the [Datenlizenz Deutschland – Zero – 2.0](https://www.govdata.de/dl-de/zero-2-0). Heights are DHHN2016 and positions ETRS89 / UTM 32N (EPSG:25832).
