// Command sharkviewer serves the Shark livery configurator from an embedded filesystem.
//
//	sharkviewer                       # http://localhost:8080
//	sharkviewer -addr :9000
//	sharkviewer -addr :443 -cert fullchain.pem -key privkey.pem
//	SHARK_AUTH=luuk:secret sharkviewer   # optional HTTP basic auth
//	sharkviewer -data /var/lib/sharkviewer -upload-key s3cret   # store custom designs
package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"embed"
	"encoding/hex"
	"encoding/json"
	"flag"
	"io/fs"
	"log"
	"mime"
	"net/http"
	"os"
	"os/signal"
	"path"
	"strconv"
	"strings"
	"syscall"
	"time"
)

//go:embed web
var webFS embed.FS

type asset struct {
	body  []byte
	gz    []byte // nil when not worth compressing
	etag  string
	ctype string
}

var compressible = map[string]bool{".html": true, ".js": true, ".css": true, ".json": true, ".bin": true, ".txt": true, ".svg": true}

func loadAssets(root fs.FS) (map[string]*asset, error) {
	out := map[string]*asset{}
	err := fs.WalkDir(root, ".", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		b, err := fs.ReadFile(root, p)
		if err != nil {
			return err
		}
		ext := path.Ext(p)
		a := &asset{body: b, ctype: mime.TypeByExtension(ext)}
		if a.ctype == "" {
			a.ctype = "application/octet-stream"
		}
		sum := sha256.Sum256(b)
		a.etag = `"` + hex.EncodeToString(sum[:8]) + `"`
		if compressible[ext] && len(b) > 1024 {
			var buf bytes.Buffer
			zw, _ := gzip.NewWriterLevel(&buf, gzip.BestCompression)
			zw.Write(b)
			zw.Close()
			if buf.Len() < len(b)*9/10 {
				a.gz = buf.Bytes()
			}
		}
		out["/"+p] = a
		return nil
	})
	return out, err
}

func handler(assets map[string]*asset) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		p := path.Clean(r.URL.Path)
		if p == "/" {
			p = "/index.html"
		}
		a, ok := assets[p]
		if !ok {
			http.NotFound(w, r)
			return
		}
		h := w.Header()
		h.Set("Content-Type", a.ctype)
		h.Set("ETag", a.etag)
		h.Set("Vary", "Accept-Encoding")
		if p == "/index.html" {
			h.Set("Cache-Control", "no-cache")
		} else {
			h.Set("Cache-Control", "public, max-age=3600, must-revalidate")
		}
		if match := r.Header.Get("If-None-Match"); match != "" && strings.Contains(match, a.etag) {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		body := a.body
		if a.gz != nil && strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") {
			h.Set("Content-Encoding", "gzip")
			body = a.gz
		}
		h.Set("Content-Length", strconv.Itoa(len(body)))
		if r.Method == http.MethodHead {
			return
		}
		w.Write(body)
	})
}

func secure(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "same-origin")
		h.Set("Content-Security-Policy", "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'")
		next.ServeHTTP(w, r)
	})
}

func basicAuth(next http.Handler, cred string) http.Handler {
	user, pass, _ := strings.Cut(cred, ":")
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u, p, ok := r.BasicAuth()
		if r.URL.Path != "/healthz" && (!ok ||
			subtle.ConstantTimeCompare([]byte(u), []byte(user)) != 1 ||
			subtle.ConstantTimeCompare([]byte(p), []byte(pass)) != 1) {
			w.Header().Set("WWW-Authenticate", `Basic realm="shark", charset="UTF-8"`)
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func logged(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t := time.Now()
		next.ServeHTTP(w, r)
		log.Printf("%s %s %s %v", r.RemoteAddr, r.Method, r.URL.Path, time.Since(t).Round(time.Millisecond))
	})
}

func main() {
	defAddr := "localhost:8080"
	if p := os.Getenv("PORT"); p != "" {
		defAddr = ":" + p
	}
	addr := flag.String("addr", defAddr, "listen address (use :8080 to listen on all interfaces)")
	cert := flag.String("cert", "", "TLS certificate file (optional)")
	key := flag.String("key", "", "TLS key file (optional)")
	auth := flag.String("auth", os.Getenv("SHARK_AUTH"), "optional basic auth as user:password (or env SHARK_AUTH)")
	quiet := flag.Bool("quiet", false, "disable request logging")
	dataDir := flag.String("data", os.Getenv("SHARK_DATA"), "directory for uploaded custom designs (or env SHARK_DATA); empty = no storage")
	uploadKey := flag.String("upload-key", os.Getenv("SHARK_UPLOAD_KEY"), "key required to upload/delete designs (or env SHARK_UPLOAD_KEY); empty = uploads off")
	flag.Parse()

	mime.AddExtensionType(".bin", "application/octet-stream")
	mime.AddExtensionType(".js", "text/javascript; charset=utf-8")
	sub, err := fs.Sub(webFS, "web")
	if err != nil {
		log.Fatal(err)
	}
	assets, err := loadAssets(sub)
	if err != nil {
		log.Fatal(err)
	}

	store := &designStore{dir: *dataDir, key: *uploadKey}
	if err := json.Unmarshal(assets["/assets/template/sheet.json"].body, &store.sheet); err != nil {
		log.Fatal("sheet.json: ", err)
	}
	if store.dir != "" {
		if err := os.MkdirAll(store.dir, 0o750); err != nil {
			log.Fatal(err)
		}
		log.Printf("designs stored in %s (uploads %s)", store.dir, map[bool]string{true: "enabled", false: "disabled: no -upload-key"}[store.uploads()])
	}

	mux := http.NewServeMux()
	mux.Handle("/", handler(assets))
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("ok\n")) })
	mux.HandleFunc("GET /api/config", store.config)
	mux.HandleFunc("GET /api/designs", store.list)
	mux.HandleFunc("POST /api/designs", store.upload)
	mux.HandleFunc("DELETE /api/designs/{id}", store.remove)
	mux.HandleFunc("GET /designs/{id}", store.serve)
	mux.HandleFunc("GET /designs/{id}/thumb", store.serve)

	var h http.Handler = secure(mux)
	if *auth != "" {
		if !strings.Contains(*auth, ":") {
			log.Fatal("-auth must be user:password")
		}
		h = basicAuth(h, *auth)
	}
	if !*quiet {
		h = logged(h)
	}

	srv := &http.Server{
		Addr:              *addr,
		Handler:           h,
		ReadHeaderTimeout: 10 * time.Second,
		WriteTimeout:      5 * time.Minute,
		IdleTimeout:       120 * time.Second,
	}
	go func() {
		log.Printf("shark viewer: %d files embedded, listening on %s", len(assets), *addr)
		var err error
		if *cert != "" {
			err = srv.ListenAndServeTLS(*cert, *key)
		} else {
			err = srv.ListenAndServe()
		}
		if err != nil && err != http.ErrServerClosed {
			log.Fatal(err)
		}
	}()
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt, syscall.SIGTERM)
	<-stop
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	srv.Shutdown(ctx)
}
