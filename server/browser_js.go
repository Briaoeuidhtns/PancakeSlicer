package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"syscall/js"
	"time"
)

var browserManifest string
var browserIndexSHA256 string

func init() {
	os.Setenv("ORCA_WEB_ALLOWED_HOSTS", js.Global().Get("location").Get("host").String())
	os.Setenv("ORCA_WEB_PRINTER_NETWORK", "off")
	os.Setenv("ORCA_WEB_PRINTER_DISCOVERY", "false")
	os.Setenv("ORCA_WEB_MAX_JOBS", "1")
	os.Setenv("ORCA_WEB_LIVE_ENGINES", "0")
	os.Setenv("PANCAKE_STAGE_CACHE_MAX_MB", "0")
	initializeEngine = func(c *Config, load func(*Config) error) error {
		if browserManifest == "" {
			return errors.New("missing browser engine build manifest")
		}
		if browserIndexSHA256 == "" || os.Getenv("ORCA_BROWSER_INDEX_SHA256") != browserIndexSHA256 {
			return errors.New("bundled resources do not match the application")
		}
		raw, err := base64.StdEncoding.DecodeString(browserManifest)
		if err != nil {
			return err
		}
		var m engineIdentity
		if err := json.Unmarshal(raw, &m); err != nil {
			return err
		}
		if len(m.Binary) != 64 || len(m.Resources) != 64 {
			return errors.New("invalid bundled engine identity")
		}
		js.Global().Set("pancakeEngineDigest", m.Binary)
		c.Engine, err = engineBuild(*c, raw, m, m.Binary, m.Resources)
		if err != nil {
			return err
		}
		c.Engine.Options, err = os.ReadFile(filepath.Join(c.Resources, "browser", "options.json"))
		if err != nil {
			return err
		}
		return load(c)
	}
	serveEmbedded = serveBrowser
}

type browserExchange struct {
	ctx             context.Context
	peer            js.Value
	header          http.Header
	status          int
	ack             chan struct{}
	readBy, writeBy time.Time
	pos, size       int64
}

func (e *browserExchange) Header() http.Header                { return e.header }
func (e *browserExchange) SetWriteDeadline(t time.Time) error { e.writeBy = t; return nil }
func (e *browserExchange) SetReadDeadline(t time.Time) error  { e.readBy = t; return nil }
func (e *browserExchange) Flush() {
	if e.status == 0 {
		e.WriteHeader(200)
	}
}
func (e *browserExchange) WriteHeader(status int) {
	if e.status != 0 {
		return
	}
	e.status = status
	headers, _ := json.Marshal(e.header)
	e.peer.Call("head", status, string(headers))
}
func (e *browserExchange) Write(data []byte) (int, error) {
	e.Flush()
	if len(data) == 0 {
		return 0, nil
	}
	if err := e.ctx.Err(); err != nil {
		return 0, err
	}
	var timeout <-chan time.Time
	if !e.writeBy.IsZero() {
		timer := time.NewTimer(time.Until(e.writeBy))
		defer timer.Stop()
		timeout = timer.C
	}
	out := js.Global().Get("Uint8Array").New(len(data))
	js.CopyBytesToJS(out, data)
	e.peer.Call("chunk", out)
	select {
	case <-e.ack:
		return len(data), nil
	case <-e.ctx.Done():
		return 0, e.ctx.Err()
	case <-timeout:
		return 0, os.ErrDeadlineExceeded
	}
}
func (e *browserExchange) Read(p []byte) (int, error) {
	if err := e.ctx.Err(); err != nil {
		return 0, err
	}
	if !e.readBy.IsZero() && time.Now().After(e.readBy) {
		return 0, os.ErrDeadlineExceeded
	}
	if e.pos == e.size {
		return 0, io.EOF
	}
	if len(p) == 0 {
		return 0, nil
	}
	size := min(int64(len(p)), e.size-e.pos)
	n := js.CopyBytesToGo(p, e.peer.Call("read", float64(e.pos), float64(size)))
	if n == 0 {
		return 0, io.ErrUnexpectedEOF
	}
	e.pos += int64(n)
	return n, nil
}

func serveBrowser(handler http.Handler) {
	start := js.FuncOf(func(_ js.Value, args []js.Value) any {
		meta, peer := args[0], args[1]
		ctx, cancel := context.WithCancel(context.Background())
		e := &browserExchange{ctx: ctx, peer: peer, header: make(http.Header), ack: make(chan struct{}, 1), size: int64(meta.Get("size").Float())}
		control := js.FuncOf(func(_ js.Value, args []js.Value) any {
			if args[0].Bool() {
				cancel()
			} else {
				select {
				case e.ack <- struct{}{}:
				default:
				}
			}
			return nil
		})
		peer.Set("control", control)
		go func() {
			defer cancel()
			defer control.Release()
			defer func() {
				if v := recover(); v != nil {
					peer.Call("finish", fmt.Sprint(v))
					return
				}
				e.Flush()
				peer.Call("finish", "")
			}()
			r, err := http.NewRequestWithContext(ctx, meta.Get("method").String(), meta.Get("url").String(), e)
			if err != nil {
				http.Error(e, err.Error(), 400)
				return
			}
			r.ContentLength, r.RemoteAddr, r.RequestURI = e.size, "127.0.0.1:0", r.URL.RequestURI()
			h := meta.Get("headers")
			for i := range h.Length() {
				pair := h.Index(i)
				r.Header.Add(pair.Index(0).String(), pair.Index(1).String())
			}
			r.Header.Del("Accept-Encoding")
			handler.ServeHTTP(e, r)
		}()
		return nil
	})
	js.Global().Call("pancakeServe", start)
	select {}
}
