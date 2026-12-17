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
| `s`  | scheme id: `plain v01 v02 v03 v04 v05 mozaic net flame` |
| `c`  | colour codes for the scheme's elements, in order, without `IP ` (`M5701` = matt white) |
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
