//go:build js && wasm

package main

import (
	"net/http"
	"os"
	"path/filepath"
	"strings"
)

func registerBrowserResources(mux router, root string) {
	serve := func(w http.ResponseWriter, r *http.Request) {
		name := r.PathValue("name")
		if !filepath.IsLocal(name) || strings.ContainsAny(name, "\\\x00") {
			http.NotFound(w, r)
			return
		}
		file, err := os.Open(filepath.Join(root, name))
		if err != nil {
			http.NotFound(w, r)
			return
		}
		defer file.Close()
		info, err := file.Stat()
		if err != nil || !info.Mode().IsRegular() {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Cache-Control", "no-store")
		http.ServeContent(w, r, info.Name(), info.ModTime(), file)
	}
	mux.HandleFunc("GET /api/browser-resource/{name...}", serve)
	mux.HandleFunc("HEAD /api/browser-resource/{name...}", serve)
}
