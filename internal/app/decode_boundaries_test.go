package app

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestDecodeBoundaries(t *testing.T) {
	cases := []struct {
		name    string
		body    string
		wantErr bool
	}{
		{"valid_object", `{"a":1}`, false},
		{"valid_with_trailing_whitespace", "{\"a\":1}  \r\n\t", false},
		{"trailing_object", `{"a":1}{"b":2}`, true},
		{"trailing_null", `{"a":1} null`, true},
		{"trailing_number", `{"a":1} 123`, true},
		{"trailing_garbage", `{"a":1} garbage`, true},
		{"unknown_field", `{"a":1,"unknown":2}`, true},
		{"empty_body", ``, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var dst struct {
				A int `json:"a"`
			}
			req := httptest.NewRequest(http.MethodPost, "/api/v1/test", strings.NewReader(tc.body))
			rec := httptest.NewRecorder()
			err := decode(rec, req, &dst)
			if (err != nil) != tc.wantErr {
				t.Fatalf("body=%q: err=%v, wantErr=%v", tc.body, err, tc.wantErr)
			}
		})
	}
}
