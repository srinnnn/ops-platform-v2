package core

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"math"
	"os"
	"strings"
	"sync"
	"time"
)

type runtimeMetricObservation struct {
	Source           string     `json:"source"`
	Scope            string     `json:"scope"`
	Coverage         string     `json:"coverage"`
	FirstObservedAt  *time.Time `json:"first_observed_at"`
	LastObservedAt   *time.Time `json:"last_observed_at"`
	PercentileMethod string     `json:"percentile_method"`
	HistogramVersion int        `json:"histogram_version"`
}

type runtimeObservationTotal struct {
	count, c2, c4, c5, failed int64
	denied                    int64
	bins                      [128]int64
	observation               *runtimeMetricObservation
}

func emptyRuntimeObservationTotals() map[string]runtimeObservationTotal {
	out := map[string]runtimeObservationTotal{}
	for _, kind := range []string{"HTTP", "SQL"} {
		source, scope := "CORE_HTTP_OBSERVATIONS", "CORE_API"
		if kind == "SQL" {
			source, scope = "CORE_GORM_OBSERVATIONS", "CORE_GORM"
		}
		out[kind] = runtimeObservationTotal{observation: &runtimeMetricObservation{Source: source, Scope: scope, Coverage: "PARTIAL", PercentileMethod: "BUCKET_UPPER_BOUND", HistogramVersion: 1}}
	}
	return out
}

type runtimeObservationReadStats struct{ EpochFiles, DayFiles int }

func readRuntimeObservation(c Config, from, to, kind string) (runtimeObservationTotal, error) {
	totals, err := scanRuntimeObservations(context.Background(), c, from, to)
	return totals[kind], err
}

func scanRuntimeObservations(ctx context.Context, c Config, from, to string) (map[string]runtimeObservationTotal, error) {
	return scanRuntimeObservationsCount(ctx, c, from, to, nil)
}

func scanRuntimeObservationsCount(ctx context.Context, c Config, from, to string, stats *runtimeObservationReadStats) (map[string]runtimeObservationTotal, error) {
	out := emptyRuntimeObservationTotals()
	fail := func(err error) (map[string]runtimeObservationTotal, error) {
		return emptyRuntimeObservationTotals(), err
	}
	if err := ctx.Err(); err != nil {
		return fail(err)
	}
	if c.SharedNASRoot == "" {
		for kind, t := range out {
			t.observation = nil
			out[kind] = t
		}
		return out, nil
	}
	start, se := time.ParseInLocation(time.DateOnly, from, auditShanghai)
	end, ee := time.ParseInLocation(time.DateOnly, to, auditShanghai)
	if se != nil || ee != nil || end.Before(start) || end.After(start.AddDate(0, 0, 89)) {
		return fail(errors.New("RUNTIME_OBSERVATION_WINDOW_INVALID"))
	}
	root, err := openRuntimeObservationRoot(c, false)
	if errors.Is(err, os.ErrNotExist) {
		for kind, t := range out {
			t.observation = nil
			out[kind] = t
		}
		return out, nil
	}
	if err != nil {
		return fail(err)
	}
	defer root.Close()
	directory, err := root.Open(".")
	if err != nil {
		return fail(err)
	}
	defer directory.Close()
	// Fixed per-process reader slot plus eight in-scan IO workers. The scan
	// cannot exit/release that slot until every worker's system call has returned.
	ctx, stop := context.WithCancel(ctx)
	defer stop()
	var mu sync.Mutex
	var firstErr error
	recordError := func(err error) {
		if err == nil {
			return
		}
		mu.Lock()
		if firstErr == nil {
			firstErr = err
		}
		mu.Unlock()
		stop()
	}
	process := func(entry os.DirEntry) error {
		epochRoot, err := root.OpenRoot(entry.Name())
		if err != nil {
			return err
		}
		err = func() error {
			defer epochRoot.Close()
			var epoch runtimeObservationEpoch
			if stats != nil {
				mu.Lock()
				stats.EpochFiles++
				mu.Unlock()
			}
			if err := readRuntimeObservationJSON(epochRoot, "epoch.json", &epoch); err != nil {
				return err
			}
			if epoch.Version != 1 || epoch.ID != entry.Name() || epoch.StartedAt.IsZero() || epoch.StartedAt.After(now()) || epoch.Sequence < 0 || epoch.Sequence > maxTimingMilliseconds || epoch.CleanStop != (epoch.StoppedAt != nil) {
				return errors.New("RUNTIME_OBSERVATION_INVALID")
			}
			files, err := epochRoot.Open(".")
			if err != nil {
				return err
			}
			defer files.Close()
			for {
				entries, readErr := files.ReadDir(128)
				for _, file := range entries {
					if err := ctx.Err(); err != nil {
						return err
					}
					name := file.Name()
					if name == "epoch.json" {
						continue
					}
					if strings.HasPrefix(name, ".tmp-") && runtimeObservationID(strings.TrimPrefix(name, ".tmp-")) && file.Type()&os.ModeSymlink == 0 && !file.IsDir() {
						continue
					}
					if file.IsDir() || file.Type()&os.ModeSymlink != 0 || !strings.HasSuffix(name, ".json") {
						return errors.New("RUNTIME_OBSERVATION_UNSAFE_FILE")
					}
					day := strings.TrimSuffix(name, ".json")
					stamp, err := time.ParseInLocation(time.DateOnly, day, auditShanghai)
					if err != nil || stamp.Format(time.DateOnly) != day {
						return errors.New("RUNTIME_OBSERVATION_INVALID")
					}
					if day < from || day > to {
						continue
					}
					var frame runtimeObservationDayFile
					if stats != nil {
						mu.Lock()
						stats.DayFiles++
						mu.Unlock()
					}
					if err := readRuntimeObservationJSON(epochRoot, name, &frame); err != nil {
						return err
					}
					if frame.Version != 1 || frame.EpochID != epoch.ID || frame.Day != day || frame.Sequence <= 0 || frame.Sequence > maxTimingMilliseconds {
						return errors.New("RUNTIME_OBSERVATION_INVALID")
					}
					for _, item := range []struct {
						value runtimeObservationDay
						kind  string
					}{{frame.HTTP, "HTTP"}, {frame.SQL, "SQL"}} {
						row := item.value
						if row.Kind != item.kind || row.Day != day || row.EpochID != epoch.ID || row.Sequence != frame.Sequence || row.HistogramVersion != 1 || !validRuntimeObservationDistribution(row) {
							return errors.New("RUNTIME_OBSERVATION_INVALID")
						}
						mu.Lock()
						total := out[item.kind]
						addErr := total.add(row)
						if addErr == nil {
							out[item.kind] = total
						}
						mu.Unlock()
						if addErr != nil {
							return addErr
						}
					}
				}
				if readErr == io.EOF {
					break
				}
				if readErr != nil {
					return readErr
				}
			}
			return nil
		}()
		if err != nil {
			return err
		}
		return nil
	}
	jobs := make(chan os.DirEntry, 8)
	var workers sync.WaitGroup
	for range 8 {
		workers.Add(1)
		go func() {
			defer workers.Done()
			for entry := range jobs {
				if ctx.Err() != nil {
					return
				}
				if err := process(entry); err != nil {
					recordError(err)
					return
				}
			}
		}()
	}
	enumerate := func() error {
		for {
			entries, readErr := directory.ReadDir(128)
			for _, entry := range entries {
				if err := ctx.Err(); err != nil {
					return err
				}
				if entry.IsDir() && entry.Type()&os.ModeSymlink == 0 && strings.HasPrefix(entry.Name(), ".pending-") && runtimeObservationID(strings.TrimPrefix(entry.Name(), ".pending-")) {
					continue
				}
				if !entry.IsDir() || entry.Type()&os.ModeSymlink != 0 || !runtimeObservationID(entry.Name()) {
					return errors.New("RUNTIME_OBSERVATION_UNSAFE_DIRECTORY")
				}
				select {
				case jobs <- entry:
				case <-ctx.Done():
					return ctx.Err()
				}
			}
			if readErr == io.EOF {
				return nil
			}
			if readErr != nil {
				return readErr
			}
		}
	}
	recordError(enumerate())
	close(jobs)
	workers.Wait()
	if firstErr != nil {
		return fail(firstErr)
	}
	return out, nil
}

func (out *runtimeObservationTotal) add(row runtimeObservationDay) error {
	if row.Count > maxTimingMilliseconds-out.count {
		return errors.New("RUNTIME_OBSERVATION_INVALID")
	}
	for i := range out.bins {
		n := binary.LittleEndian.Uint64(row.Histogram[i*8:])
		if n > uint64(maxTimingMilliseconds-out.bins[i]) {
			return errors.New("RUNTIME_OBSERVATION_INVALID")
		}
		out.bins[i] += int64(n)
	}
	if row.Count > 0 {
		first, last := row.FirstObservedAt.UTC(), row.LastObservedAt.UTC()
		if out.observation.FirstObservedAt == nil || first.Before(*out.observation.FirstObservedAt) {
			out.observation.FirstObservedAt = &first
		}
		if out.observation.LastObservedAt == nil || last.After(*out.observation.LastObservedAt) {
			out.observation.LastObservedAt = &last
		}
	}
	out.count += row.Count
	out.c2 += row.Count2xx
	out.c4 += row.Count4xx
	out.c5 += row.Count5xx
	out.failed += row.ErrorCount
	out.denied += *row.DeniedCount
	return nil
}

// A process has one optional reader, never one unbounded NAS goroutine per
// request. A timed-out system call retains its slot until it actually exits.
func (a *App) readRuntimeObservationWindow(parent context.Context, from, to string) (map[string]runtimeObservationTotal, error) {
	if a == nil || a.runtimeObservation == nil {
		return emptyRuntimeObservationTotals(), errors.New("RUNTIME_OBSERVATION_UNAVAILABLE")
	}
	o := a.runtimeObservation
	ctx, cancel := context.WithTimeout(parent, 750*time.Millisecond)
	defer cancel()
	if err := ctx.Err(); err != nil {
		return emptyRuntimeObservationTotals(), err
	}
	select {
	case o.readSlot <- struct{}{}:
	default:
		return emptyRuntimeObservationTotals(), errors.New("RUNTIME_OBSERVATION_READER_BUSY")
	}
	type result struct {
		totals map[string]runtimeObservationTotal
		err    error
	}
	done := make(chan result, 1)
	go func() {
		defer func() { <-o.readSlot }()
		totals, err := o.scan(ctx, a.Config, from, to)
		done <- result{totals, err}
	}()
	select {
	case <-ctx.Done():
		return emptyRuntimeObservationTotals(), ctx.Err()
	case r := <-done:
		return r.totals, r.err
	}
}

func validRuntimeObservationDistribution(row runtimeObservationDay) bool {
	if row.DeniedCount == nil || *row.DeniedCount < 0 || *row.DeniedCount > row.Count4xx {
		return false
	}
	if row.Count < 0 || row.Count > maxTimingMilliseconds || row.Count2xx < 0 || row.Count4xx < 0 || row.Count5xx < 0 || row.ErrorCount < 0 || row.Count2xx > row.Count || row.Count4xx > row.Count-row.Count2xx || row.Count5xx > row.Count-row.Count2xx-row.Count4xx || row.ErrorCount > row.Count || len(row.Histogram) != 128*8 {
		return false
	}
	var sum uint64
	for i := range 128 {
		n := binary.LittleEndian.Uint64(row.Histogram[i*8:])
		if n > uint64(row.Count)-sum {
			return false
		}
		sum += n
	}
	if sum != uint64(row.Count) {
		return false
	}
	if row.Count == 0 {
		return row.FirstObservedAt == nil && row.LastObservedAt == nil
	}
	return row.FirstObservedAt != nil && row.LastObservedAt != nil && !row.LastObservedAt.Before(*row.FirstObservedAt) && !row.LastObservedAt.After(now()) && row.FirstObservedAt.In(auditShanghai).Format(time.DateOnly) == row.Day && row.LastObservedAt.In(auditShanghai).Format(time.DateOnly) == row.Day
}

type runtimeAccessDenials struct {
	Source      string                    `json:"source"`
	State       string                    `json:"state"`
	Date        string                    `json:"date"`
	Count       *int64                    `json:"count"`
	Observation *runtimeMetricObservation `json:"observation,omitempty"`
}

func currentAccessDenials(c Config, date string, filters auditEventFilters) *runtimeAccessDenials {
	out := &runtimeAccessDenials{Source: "CORE_HTTP_OBSERVATIONS", State: "NOT_CONNECTED", Date: date}
	if filters.brandID != "" || filters.applicationID != "" || filters.actorID != "" {
		out.State = "UNATTRIBUTABLE"
		return out
	}
	t, err := readRuntimeObservation(c, date, date, "HTTP")
	out.Observation = t.observation
	if err != nil {
		out.State = "UNAVAILABLE"
		if out.Observation != nil {
			out.Observation.FirstObservedAt, out.Observation.LastObservedAt = nil, nil
		}
		return out
	}
	if t.count > 0 {
		out.State = "PARTIAL"
		out.Count = &t.denied
	}
	return out
}

func (a *App) readAccessDenials(ctx context.Context, date string, filters auditEventFilters) *runtimeAccessDenials {
	if filters.brandID != "" || filters.applicationID != "" || filters.actorID != "" {
		return &runtimeAccessDenials{Source: "CORE_HTTP_OBSERVATIONS", State: "UNATTRIBUTABLE", Date: date}
	}
	totals, err := a.readRuntimeObservationWindow(ctx, date, date)
	t := totals["HTTP"]
	out := &runtimeAccessDenials{Source: "CORE_HTTP_OBSERVATIONS", State: "NOT_CONNECTED", Date: date, Observation: t.observation}
	if err != nil {
		out.State = "UNAVAILABLE"
		return out
	}
	if t.count > 0 {
		out.State = "PARTIAL"
		out.Count = &t.denied
	}
	return out
}

func (t runtimeObservationTotal) percentile(q float64) *float64 {
	if t.count == 0 {
		return nil
	}
	target := int64(math.Ceil(float64(t.count) * q))
	var sum int64
	for i, n := range t.bins {
		sum += n
		if sum >= target {
			if i == 127 {
				return nil
			}
			value := runtimeHistogramBounds[i]
			return &value
		}
	}
	return nil
}

func nativeObservedAPI(c Config, from, to string) runtimeAPIMetrics {
	t, err := readRuntimeObservation(c, from, to, "HTTP")
	return runtimeAPIObservation(t, err)
}

func runtimeAPIObservation(t runtimeObservationTotal, err error) runtimeAPIMetrics {
	out := runtimeAPIMetrics{State: "NOT_CONNECTED", Observation: t.observation}
	if err != nil {
		out.State = "UNAVAILABLE"
		out.Observation.FirstObservedAt, out.Observation.LastObservedAt = nil, nil
		return out
	}
	if t.count == 0 {
		return out
	}
	s, client, e := float64(t.c2)/float64(t.count), float64(t.c4)/float64(t.count), float64(t.c5)/float64(t.count)
	return runtimeAPIMetrics{State: "PARTIAL", RequestCount: &t.count, SuccessRatio: &s, ClientErrorRatio: &client, ServerErrorRatio: &e, P50MS: t.percentile(.5), P95MS: t.percentile(.95), P99MS: t.percentile(.99), Observation: t.observation}
}

func nativeObservedQueries(c Config, from, to string) runtimeDatabaseQueryMetrics {
	t, err := readRuntimeObservation(c, from, to, "SQL")
	return runtimeQueryObservation(t, err)
}

func runtimeQueryObservation(t runtimeObservationTotal, err error) runtimeDatabaseQueryMetrics {
	out := runtimeDatabaseQueryMetrics{State: "NOT_CONNECTED", Observation: t.observation}
	if err != nil {
		out.State = "UNAVAILABLE"
		out.Observation.FirstObservedAt, out.Observation.LastObservedAt = nil, nil
		return out
	}
	if t.count == 0 {
		return out
	}
	ratio := float64(t.failed) / float64(t.count)
	return runtimeDatabaseQueryMetrics{State: "PARTIAL", ErrorRatio: &ratio, P95MS: t.percentile(.95), Observation: t.observation}
}
