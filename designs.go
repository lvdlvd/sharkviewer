package main

import (
	"bytes"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	_ "image/jpeg"
	"image/png"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode"
)

// sheetLayout mirrors web/assets/template/sheet.json (only what the server needs).
type sheetLayout struct {
	Width  int `json:"width"`
	Height int `json:"height"`
	Side   struct {
		Y int `json:"y"`
		H int `json:"h"`
	} `json:"side"`
}

type designMeta struct {
	ID      string    `json:"id"`
	Name    string    `json:"name"`
	Created time.Time `json:"created"`
	Format  string    `json:"format"`
	Size    int       `json:"size"`
	Width   int       `json:"width"`
	Height  int       `json:"height"`
}

type designStore struct {
	dir   string
	key   string
	sheet sheetLayout
	mu    sync.Mutex
}

const maxUpload = 40 << 20

var idRe = regexp.MustCompile(`^[0-9a-f]{16}$`)

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

func jsonError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

func (s *designStore) enabled() bool        { return s != nil && s.dir != "" }
func (s *designStore) uploads() bool        { return s.enabled() && s.key != "" }
func (s *designStore) path(n string) string { return filepath.Join(s.dir, n) }

func (s *designStore) authorized(r *http.Request) bool {
	k := r.Header.Get("X-Upload-Key")
	return s.uploads() && subtle.ConstantTimeCompare([]byte(k), []byte(s.key)) == 1
}

func (s *designStore) config(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, 200, map[string]bool{"designs": s.enabled(), "uploads": s.uploads()})
}

func (s *designStore) list(w http.ResponseWriter, r *http.Request) {
	if !s.enabled() {
		writeJSON(w, 200, []designMeta{})
		return
	}
	files, _ := filepath.Glob(s.path("*.json"))
	out := []designMeta{}
	for _, f := range files {
		var m designMeta
		if b, err := os.ReadFile(f); err == nil && json.Unmarshal(b, &m) == nil && idRe.MatchString(m.ID) {
			out = append(out, m)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Created.After(out[j].Created) })
	writeJSON(w, 200, out)
}

func cleanName(n string) string {
	n = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, strings.TrimSpace(n))
	if r := []rune(n); len(r) > 60 {
		n = string(r[:60])
	}
	if n == "" {
		n = "Custom design"
	}
	return n
}

func (s *designStore) upload(w http.ResponseWriter, r *http.Request) {
	if !s.uploads() {
		jsonError(w, http.StatusForbidden, "uploads are disabled on this server")
		return
	}
	if !s.authorized(r) {
		jsonError(w, http.StatusUnauthorized, "wrong upload key")
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxUpload))
	if err != nil {
		jsonError(w, http.StatusRequestEntityTooLarge, "image too large (max 40 MB)")
		return
	}
	cfg, format, err := image.DecodeConfig(bytes.NewReader(body))
	if err != nil || (format != "png" && format != "jpeg") {
		jsonError(w, http.StatusUnsupportedMediaType, "expected a PNG or JPEG image")
		return
	}
	want := float64(s.sheet.Height) / float64(s.sheet.Width)
	got := float64(cfg.Height) / float64(cfg.Width)
	if cfg.Width < 1024 || cfg.Width > 8192 || got < want*0.99 || got > want*1.01 {
		jsonError(w, http.StatusBadRequest, fmt.Sprintf("image is %dx%d; it must be the template sheet (%dx%d, or the same proportions)", cfg.Width, cfg.Height, s.sheet.Width, s.sheet.Height))
		return
	}
	img, _, err := image.Decode(bytes.NewReader(body))
	if err != nil {
		jsonError(w, http.StatusBadRequest, "could not decode image: "+err.Error())
		return
	}
	sum := sha256.Sum256(body)
	m := designMeta{
		ID: hex.EncodeToString(sum[:8]), Name: cleanName(r.URL.Query().Get("name")), Created: time.Now().UTC(),
		Format: format, Size: len(body), Width: cfg.Width, Height: cfg.Height,
	}
	thumb := s.thumbnail(img)

	s.mu.Lock()
	defer s.mu.Unlock()
	if old, err := os.ReadFile(s.path(m.ID + ".json")); err == nil { // same image uploaded again: keep it, rename
		var om designMeta
		if json.Unmarshal(old, &om) == nil {
			m.Created = om.Created
		}
	}
	mb, _ := json.MarshalIndent(m, "", " ")
	for name, data := range map[string][]byte{m.ID + ".img": body, m.ID + ".thumb.png": thumb, m.ID + ".json": mb} {
		if err := atomicWrite(s.path(name), data); err != nil {
			log.Printf("design store: %v", err)
			jsonError(w, http.StatusInternalServerError, "could not store design")
			return
		}
	}
	log.Printf("design %s uploaded (%q, %d bytes)", m.ID, m.Name, m.Size)
	writeJSON(w, http.StatusCreated, m)
}

func atomicWrite(path string, data []byte) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), ".tmp-*")
	if err != nil {
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		os.Remove(tmp.Name())
		return err
	}
	if err := tmp.Close(); err != nil {
		os.Remove(tmp.Name())
		return err
	}
	return os.Rename(tmp.Name(), path)
}

// thumbnail: the side panel, box-downscaled to 420 px wide.
func (s *designStore) thumbnail(img image.Image) []byte {
	b := img.Bounds()
	sc := float64(b.Dx()) / float64(s.sheet.Width)
	y0 := b.Min.Y + int(float64(s.sheet.Side.Y)*sc)
	h := int(float64(s.sheet.Side.H) * sc)
	const tw = 420
	th := h * tw / b.Dx()
	dst := image.NewNRGBA(image.Rect(0, 0, tw, th))
	fx := float64(b.Dx()) / tw
	fy := float64(h) / float64(th)
	for ty := 0; ty < th; ty++ {
		for tx := 0; tx < tw; tx++ {
			var r, g, bl, n uint64
			for sy := int(float64(ty) * fy); sy < int(float64(ty+1)*fy); sy++ {
				for sx := int(float64(tx) * fx); sx < int(float64(tx+1)*fx); sx++ {
					cr, cg, cb, _ := img.At(b.Min.X+sx, y0+sy).RGBA()
					r, g, bl, n = r+uint64(cr), g+uint64(cg), bl+uint64(cb), n+1
				}
			}
			if n > 0 {
				dst.Set(tx, ty, color.NRGBA{uint8(r / n >> 8), uint8(g / n >> 8), uint8(bl / n >> 8), 255})
			}
		}
	}
	var out bytes.Buffer
	png.Encode(&out, dst)
	return out.Bytes()
}

func (s *designStore) serve(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !s.enabled() || !idRe.MatchString(id) {
		http.NotFound(w, r)
		return
	}
	var m designMeta
	b, err := os.ReadFile(s.path(id + ".json"))
	if err != nil || json.Unmarshal(b, &m) != nil {
		http.NotFound(w, r)
		return
	}
	file, ctype := id+".img", "image/"+m.Format
	if strings.HasSuffix(r.URL.Path, "/thumb") {
		file, ctype = id+".thumb.png", "image/png"
	}
	data, err := os.ReadFile(s.path(file))
	if err != nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", ctype)
	w.Header().Set("Cache-Control", "public, max-age=31536000, immutable") // content-addressed
	w.Header().Set("ETag", `"`+id+`"`)
	if strings.Contains(r.Header.Get("If-None-Match"), id) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	w.Write(data)
}

func (s *designStore) remove(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !s.authorized(r) {
		jsonError(w, http.StatusUnauthorized, "wrong upload key")
		return
	}
	if !idRe.MatchString(id) {
		jsonError(w, http.StatusNotFound, "no such design")
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, err := os.Stat(s.path(id + ".json")); err != nil {
		jsonError(w, http.StatusNotFound, "no such design")
		return
	}
	for _, f := range []string{id + ".json", id + ".img", id + ".thumb.png"} {
		os.Remove(s.path(f))
	}
	log.Printf("design %s deleted", id)
	w.WriteHeader(http.StatusNoContent)
}
