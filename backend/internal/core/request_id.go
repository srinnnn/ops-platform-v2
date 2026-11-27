package core

import (
	"context"
	"net/http"
)

type requestIDContextKey struct{}

// The server assigns this once at App.ServeHTTP, before any handler or HA gate.
// Neither the incoming header nor response headers are an identity source.
type requestIDResponseWriter struct {
	http.ResponseWriter
	id string
}

func (w *requestIDResponseWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

func beginRequest(w http.ResponseWriter, r *http.Request) (http.ResponseWriter, *http.Request) {
	id := newID()
	w.Header().Set("X-Request-ID", id)
	return &requestIDResponseWriter{ResponseWriter: w, id: id}, r.WithContext(context.WithValue(r.Context(), requestIDContextKey{}, id))
}

func serverRequestID(r *http.Request) string {
	id, _ := r.Context().Value(requestIDContextKey{}).(string)
	return id
}

func responseRequestID(w http.ResponseWriter) *requestIDResponseWriter {
	if scoped, ok := w.(*requestIDResponseWriter); ok {
		return scoped
	}
	// Support the existing direct response/error helper callers (including unit
	// tests). Production HTTP requests already carry the wrapper from beginRequest.
	return &requestIDResponseWriter{ResponseWriter: w, id: newID()}
}
