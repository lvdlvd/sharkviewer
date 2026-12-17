# Shark livery configurator
#   make            build the server for this machine (assets are already in web/)
#   make linux      cross-compile for a typical rented server (linux/amd64 + linux/arm64)
#   make assets     regenerate web/assets from the STL kit + look-book PDF (needs python3, numpy, opencv, pymupdf)
#   make run        serve on http://localhost:8080

MODEL ?= ../Model Shark Small
PDF   ?= ../Shark-look-book-2023-v02.pdf
GOFLAGS = -trimpath -ldflags "-s -w"

sharkviewer: main.go $(shell find web -type f)
	go build $(GOFLAGS) -o $@ .

linux:
	GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build $(GOFLAGS) -o dist/sharkviewer-linux-amd64 .
	GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go build $(GOFLAGS) -o dist/sharkviewer-linux-arm64 .

run: sharkviewer
	./sharkviewer

assets:
	python3 build/mesh.py "$(MODEL)" web/assets/shark.bin
	python3 build/extract.py "$(PDF)"
	python3 build/palette.py
	python3 build/run.py build/register.py v01 v02 v03 v04 v05 mozaic net flame
	python3 build/run.py build/masks.py
	python3 build/schemes.py
	python3 build/thumbs.py
	python3 build/run.py build/template.py

.PHONY: linux run assets
