import cv2, json, numpy as np
cols = [
 [("5701","White"),("M5701","White Matt"),("5703","Transparent"),("M5703","Transparent Matt"),("5782","Cream"),("5781","Beige"),("5780","Sand"),("5712","Primrose"),("5714","Bright Yellow")],
 [("5715","Yellow"),("5717","Explosive Yellow"),("5716","Sunflower"),("5720","Apricot"),("5721","Marigold"),("5722","Orange"),("5723","Tangerine"),("5719","Imitation Gold"),("5772","Intense Orange")],
 [("5725","Warm Red"),("5726","Poppy"),("5724","Bright Red"),("5774","Crimson"),("5728","Flame Red"),("5727","Medium Red"),("5729","Tomato"),("5738","Red"),("5732","Carmine Red")],
 [("5730","Cherry"),("5733","Scarlet"),("5735","Ruby"),("5734","Burgundy"),("5771","Pink"),("5776","Cyclamen"),("5773","Lavender"),("5779","Violet"),("5744","Skanska Blue")],
 [("5745","Stratos Blue"),("5759","Mid Blue"),("5757","King Blue"),("5756","Royal Blue"),("5760","Deep Blue"),("5764","Denim Blue"),("5749","Ultramarine"),("5755","Atlantic Blue"),("5747","Reflex Blue")],
 [("5746","Vivid Blue"),("5748","Cosmos"),("5743","Marina"),("5739","Dynamic Blue"),("5741","Ocean"),("5740","Olympic Blue"),("5742","Pacific"),("5736","Light Blue"),("5737","Sky")],
 [("5767","Turquoise"),("5769","Aegean"),("5768","Light Aqua"),("5753","Peppermint"),("5754","Lime"),("5758","Grass"),("5770","Tropical Green"),("5762","Cactus"),("5763","Kelly Green")],
 [("5765","Forest Green"),("5766","Dark Green"),("5794","Chocolate"),("5710","Pearl Grey"),("5711","Light Grey"),("5705","Dove Grey"),("5704","Tele Grey"),("5706","Reef Grey"),("5707","Graphite")],
 [("5798","Dark Grey"),("5796","Silver"),("5786","Sparkling Silver"),("5797","Gold"),("5787","Sparkling Gold"),("5793","Silver Shadow"),("5799","Gun Metal"),("5792","Light Granite"),("5795","Granite")],
]
out = []
for k, names in enumerate(cols):
    im = cv2.imread(f"build/src/palette_{k}.png")[:, :, ::-1].astype(np.float64)
    col = im[:, 20:120].mean(1).sum(1)
    rows = np.nonzero(col > 30)[0]
    # split into runs
    runs, start = [], rows[0]
    for a, b in zip(rows[:-1], rows[1:]):
        if b != a + 1:
            runs.append((start, a)); start = b
    runs.append((start, rows[-1]))
    runs = [r for r in runs if r[1] - r[0] > 25]
    assert len(runs) == 9, (k, runs)
    for (r0, r1), (code, name) in zip(runs, names):
        c = np.median(im[r0 + 8:r1 - 8, 25:115].reshape(-1, 3), 0)
        finish = "matt" if code.startswith("M") else ("sparkle" if "Sparkling" in name else ("metallic" if name in ("Silver", "Gold", "Gun Metal", "Silver Shadow") else "gloss"))
        out.append({"code": "IP " + code, "name": name, "hex": "#%02x%02x%02x" % tuple(int(round(x)) for x in c), "finish": finish})
json.dump(out, open("web/assets/palette.json", "w"), indent=0)
print(len(out)); print(out[:3], out[-1])
