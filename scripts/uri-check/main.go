// Compare the TypeScript URI corpus with the pinned Go net/url parser.
package main

import (
	"encoding/json"
	"fmt"
	"net/url"
	"os"
)

type Input struct {
	URI string `json:"uri"`
}
type Result struct {
	URI      string `json:"uri"`
	Accepted bool   `json:"accepted"`
	Scheme   string `json:"scheme"`
	Host     string `json:"host"`
	Port     string `json:"port"`
}

func main() {
	var inputs []Input
	if err := json.NewDecoder(os.Stdin).Decode(&inputs); err != nil {
		panic(err)
	}
	results := make([]Result, 0, len(inputs))
	for _, in := range inputs {
		r := Result{URI: in.URI}
		u, err := url.ParseRequestURI(in.URI)
		if err == nil {
			r.Accepted = true
			r.Scheme = u.Scheme
			r.Host = u.Host
			r.Port = u.Port()
		}
		results = append(results, r)
	}
	if err := json.NewEncoder(os.Stdout).Encode(results); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
