# Shark livery configurator

A single Go binary that serves an interactive 3D viewer for the SHARK.AERO Shark.
It lets you pick one of the look-book schemes, set the colour of each element of that scheme
from the 81-colour ImagePerfect list, add a registration, rotate the aircraft, share the
configuration as a URL and print a one-page sheet.

Everything (HTML/JS, three.js, the model, the masks) is compiled into the binary with `embed.FS`.
There are no runtime dependencies and no external network calls.

## Run

```sh
./sharkviewer                      # http://localhost:8080 (loopback only)
./sharkviewer -addr :8080          # all interfaces
./sharkviewer -addr :443 -cert fullchain.pem -key privkey.pem
SHARK_AUTH=luuk:changeme ./sharkviewer -addr :8080   # optional basic auth (or -auth user:pass)
```

`PORT=9000` in the environment changes the default address to `:9000`. `/healthz` returns `ok`.
Responses are gzip-compressed once at startup and carry ETags, so after the first visit
the 6.4 MB model (2.8 MB on the wire) comes from the browser cache.

## Custom designs (artist workflow)

An artist can paint a complete livery on a flat template, and the viewer drapes it over the 3D model.

1. Download the template from the app (**Template PNG**, or **SVG** with layers for Illustrator, Inkscape or Affinity).
   It's one 2048 × 6174 px sheet with four projections of the model:
   **left side** (nose left), **right side** (nose right, optional), **top** (seen from above) and **underside**
   (seen from below). The fuselage blends the side, top and underside views by surface angle; wings and
   stabiliser use top and underside. A blank right side mirrors the left side; paint it when lettering or
   graphics differ (e.g. a registration that must read correctly on both sides).
2. Paint inside the white shapes. Anything painted (gradients, illustrations, photos, lettering) is used **as drawn**, with two exceptions:
   * **Pure white** stays the **base colour**, which the customer can change.
   * **Key colours** become **colour slots** the customer picks from the foil palette:
     `#FF00FF` `#00FF00` `#00FFFF` `#0000FF` `#FF8000` `#8000FF`. Anti-aliased edges are unmixed,
     so a configurable stripe can sit cleanly over artwork. Don't use these exact values as "real" colours.
   * The canopy is always rendered as glass; paint under it is ignored.
3. Hide the cyan guide layer (the uploader also removes it if forgotten), keep the canvas size, export PNG.
4. In the app: **Upload artwork…** (or drag the PNG onto the 3D view). It's processed in the browser.
   To get a shareable link, give it a name and **Save & share** with the upload key.

`docs/example-design.png` is a sample sheet with artwork, lettering on both sides and four key colours.

Designs are stored content-addressed in the data directory (`<id>.img`, `<id>.thumb.png`, `<id>.json`);
the link is `/?s=d:<id>&c=…`. Uploads need `-upload-key`; without `-data` the app is preview-only.

```sh
./sharkviewer -data ./designs -upload-key 's3cret'          # or SHARK_DATA / SHARK_UPLOAD_KEY
curl -X POST -H 'X-Upload-Key: s3cret' --data-binary @design.png 'http://localhost:8080/api/designs?name=Sunset'
curl -X DELETE -H 'X-Upload-Key: s3cret' http://localhost:8080/api/designs/<id>
```

API: `GET /api/config`, `GET /api/designs`, `POST /api/designs?name=` (PNG/JPEG, ≤ 40 MB, template
proportions), `DELETE /api/designs/{id}`, `GET /designs/{id}`, `GET /designs/{id}/thumb`.

## Deploy on shark.callippo.net

The easiest way to get HTTPS is Caddy in front of the binary. Caddy gets and renews the
Let's Encrypt certificate itself.

```sh
# on the server
sudo install -m 755 dist/sharkviewer-linux-amd64 /usr/local/bin/sharkviewer
sudo cp deploy/sharkviewer.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now sharkviewer
# Caddy: append deploy/Caddyfile to /etc/caddy/Caddyfile, then
sudo systemctl reload caddy
```

The unit keeps designs in `/var/lib/sharkviewer` (systemd `StateDirectory`). Set the upload key with
`sudo systemctl edit sharkviewer` → `[Service]` `Environment=SHARK_UPLOAD_KEY=…`, then restart.

DNS: an A/AAAA record for `shark.callippo.net` pointing at the server, with ports 80 and 443 open.
Without Caddy you can point `-cert/-key` at existing certificates and listen on `:443` directly
(the binary then needs `CAP_NET_BIND_SERVICE`).

The look-book artwork and the kit model belong to SHARK.AERO. If the site is public,
consider enabling basic auth (`SHARK_AUTH` in the unit file).

## Shareable URL

```
/?s=v04&c=5711.5747.5733&b=5701&r=HB-ABC&rc=5795&v=-35,68,620
```

| param | meaning |
|---|---|
| `s`  | scheme id: `plain v01 v02 v03 v04 v05 mozaic net flame`, or `d:<id>` for a saved custom design |
| `c`  | colour codes for the scheme's elements (custom: the six key colours), in order, without `IP ` (`M5701` = matt white) |
| `b`  | base colour |
| `r`, `rc` | registration text and its colour |
| `v`  | camera azimuth, polar angle, distance |

## How it was made (and what is approximate)

* **Model**: the six STL files in `Model Shark Small` are a 3D-print kit laid out on a print bed.
  `build/mesh.py` reassembles them by matching the mating faces: the nose to the fuselage face,
  the wing roots to the elliptical spar sockets on the fuselage stubs (5° dihedral), the
  stabiliser halves through the tail slot, and the propeller onto the spinner boss. The landing
  gear is left out (the look-book drawings show the aircraft clean too). Output: `web/assets/shark.bin`.
* **Schemes**: the look-book drawings are raster images (side view, plus a top view for V01–V05).
  `build/register.py` fits each drawing to the model's silhouette (side IoU ≈ 0.89).
  `build/masks.py` removes the airbrushed shading, inpaints the panel lines common to all drawings,
  blanks the sample registrations and logos, and classifies every pixel against the scheme's sample
  colours. The result is one coverage mask per colour element (RGBA PNGs), so any palette colour can be substituted.
* **Projection**: the fuselage, fin and nose get the side view projected across (mirrored on the
  starboard side, as on the real aircraft). The tops of the wings and stabiliser get the top view.
  Undersides stay base colour, because the look book doesn't show them.
* **Palette**: `build/palette.py` samples the 81 swatches from the colour-list page. Screen colours
  are approximations of the foils, so use physical samples for the final choice.
* **Limitations**: Mozaic, Net and Flame have no top view in the look book, so their wings stay
  plain. Flame's gradients are reduced to its six colours. Hair-thin pinlines (e.g. V04's red edge)
  are below the drawing's resolution and are lost. Top and bottom of the fuselage fade to base colour
  where a side projection would smear.

## Rebuild assets

```sh
pip install numpy opencv-python-headless pymupdf
make assets MODEL="path/to/Model Shark Small" PDF=path/to/Shark-look-book-2023-v02.pdf
make            # or: make linux
```

Hand-tuned inputs live in `build/schemes_spec.json` (slot names, sample colours, blank boxes,
per-scheme options) and `build/presets_override.json` (sample presets as palette codes).

Third-party: three.js r170 (MIT), see `web/vendor/LICENSE-three.txt`.
