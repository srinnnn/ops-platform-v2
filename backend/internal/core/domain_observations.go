package core

import (
	"bytes"
	"encoding/json"
	"errors"
	"math"
	"net/url"
	"regexp"
	"sort"
	"strings"

	"gorm.io/gorm"
)

type publicDomainMetric struct {
	ID    string       `json:"metric_id"`
	Label string       `json:"label"`
	Unit  string       `json:"unit"`
	Value *json.Number `json:"value"`
}

type domainObservation struct {
	EventCoverage string               `json:"event_coverage"`
	MetricsState  string               `json:"metrics_state"`
	Metrics       []publicDomainMetric `json:"metrics"`
}

func emptyDomainObservation(state string) domainObservation {
	return domainObservation{EventCoverage: "UNKNOWN", MetricsState: state, Metrics: []publicDomainMetric{}}
}

var metricLabel = regexp.MustCompile(`^[\p{L}\p{N}（）()％% /·._-]{1,64}$`)

func readDomainObservations(db *gorm.DB, q url.Values) (map[string]domainObservation, error) {
	if db.Dialector.Name() != "postgres" {
		return nil, errors.New("domain observations require PostgreSQL")
	}
	rows, err := db.Raw(`SELECT module_scope,event_coverage,metrics_complete,CASE WHEN metrics_complete AND octet_length(metrics::text)<=32768 THEN metrics END FROM (
	SELECT module_scope,event_coverage,metrics_complete,metrics,row_number() OVER (PARTITION BY module_scope) AS n
	FROM public.ops_domain_observation_snapshots WHERE from_date=CAST(? AS date) AND to_date=CAST(? AS date) AND brand_scope=? AND application_scope=?
	AND module_scope IN ('P1','P2','P3','P4')) AS matched WHERE n<=2`, q.Get("from"), q.Get("to"), q.Get("brand_id"), q.Get("application_id")).Rows()
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	types, err := rows.ColumnTypes()
	if err != nil {
		return nil, err
	}
	if types[1].DatabaseTypeName() != "TEXT" || types[2].DatabaseTypeName() != "BOOL" || types[3].DatabaseTypeName() != "JSONB" {
		return nil, errors.New("invalid domain observation columns")
	}
	out := map[string]domainObservation{}
	for rows.Next() {
		var module string
		var coverage *string
		var complete *bool
		var raw []byte
		if err := rows.Scan(&module, &coverage, &complete, &raw); err != nil {
			return nil, err
		}
		if _, duplicate := out[module]; duplicate {
			out[module] = emptyDomainObservation("UNAVAILABLE")
			continue
		}
		d := emptyDomainObservation("NOT_CONNECTED")
		if coverage != nil {
			switch *coverage {
			case "COMPLETE", "PARTIAL", "NOT_CONNECTED", "UNKNOWN":
				d.EventCoverage = *coverage
			}
		}
		if complete != nil && *complete {
			m, ok := decodeDomainMetrics(raw)
			if ok {
				d.MetricsState = "AVAILABLE"
				d.Metrics = m
			} else {
				d.MetricsState = "UNAVAILABLE"
			}
		}
		out[module] = d
	}
	return out, rows.Err()
}

func decodeDomainMetrics(raw []byte) ([]publicDomainMetric, bool) {
	var rows []map[string]json.RawMessage
	if err := json.Unmarshal(raw, &rows); err != nil || rows == nil || len(rows) > 32 {
		return nil, false
	}
	seen := map[string]bool{}
	out := make([]publicDomainMetric, 0, len(rows))
	for _, row := range rows {
		var m publicDomainMetric
		if len(row) != 4 || json.Unmarshal(row["metric_id"], &m.ID) != nil || !validID(m.ID) || seen[m.ID] || json.Unmarshal(row["label"], &m.Label) != nil || !metricLabel.MatchString(m.Label) || strings.TrimSpace(m.Label) != m.Label || json.Unmarshal(row["unit"], &m.Unit) != nil {
			return nil, false
		}
		switch m.Unit {
		case "COUNT", "MS", "PERCENT":
		default:
			return nil, false
		}
		value, ok := row["value"]
		if !ok {
			return nil, false
		}
		if !bytes.Equal(value, []byte("null")) {
			if len(value) == 0 || value[0] < '0' || value[0] > '9' {
				return nil, false
			}
			n := json.Number(string(value))
			v, err := n.Float64()
			if err != nil || math.IsInf(v, 0) || v < 0 || v > 1<<53-1 {
				return nil, false
			}
			if m.Unit == "PERCENT" {
				if v > 100 {
					return nil, false
				}
			} else if _, err := n.Int64(); err != nil {
				return nil, false
			}
			m.Value = &n
		}
		seen[m.ID] = true
		out = append(out, m)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out, true
}
