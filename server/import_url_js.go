package main

import (
	"context"
	"io"
	"net/http"
	"strings"
	"syscall/js"
)

type browserImportTransport struct{ http.Transport }

func init() {
	urlImportTransport = func() http.RoundTripper { return &browserImportTransport{} }
}

func browserOwnAPIURL(raw string) (blocked bool) {
	defer func() {
		if r := recover(); r != nil {
			if _, ok := r.(js.Error); !ok {
				panic(r)
			}
			blocked = true
		}
	}()
	u := js.Global().Get("URL").New(raw)
	path := u.Get("pathname").String()
	return u.Get("origin").String() == js.Global().Get("location").Get("origin").String() && (path == "/api" || strings.HasPrefix(path, "/api/"))
}

func (t *browserImportTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	if browserOwnAPIURL(req.URL.String()) {
		if req.Body != nil {
			req.Body.Close()
		}
		return nil, importError(400, "Choose a model URL outside this app's API.")
	}
	r := req.Clone(req.Context())
	r.Header.Set("js.fetch:mode", "cors")
	r.Header.Set("js.fetch:credentials", "omit")
	resp, err := t.Transport.RoundTrip(r)
	if err != nil {
		return nil, err
	}
	body := resp.Body
	resp.Body = &browserImportBody{body, context.AfterFunc(req.Context(), func() { body.Close() })}
	return resp, nil
}

type browserImportBody struct {
	io.ReadCloser
	stop func() bool
}

func (b *browserImportBody) Close() error {
	if b.stop() {
		return b.ReadCloser.Close()
	}
	return nil
}
