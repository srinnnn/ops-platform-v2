package core

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"math"
	"os"
	"sort"
	"strings"
	"sync"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

const runtimeObservationDirectory = "runtime-observations-v1"
const runtimeHistogramVersion = 1

type runtimeObservationEpoch struct {
	Version       int        `json:"version"`
	ID            string     `json:"id"`
	Sequence      int64      `json:"sequence"`
	StartedAt     time.Time  `json:"started_at"`
	LastFlushedAt *time.Time `json:"last_flushed_at"`
	StoppedAt     *time.Time `json:"stopped_at"`
	CleanStop     bool       `json:"clean_stop"`
	GapDetected   bool       `json:"gap_detected"`
}

type runtimeObservationDay struct {
	EpochID          string     `json:"epoch_id"`
	Day              string     `json:"day"`
	Kind             string     `json:"kind"`
	Sequence         int64      `json:"sequence"`
	HistogramVersion int        `json:"histogram_version"`
	Count            int64      `json:"count"`
	Count2xx         int64      `json:"count_2xx"`
	Count4xx         int64      `json:"count_4xx"`
	Count5xx         int64      `json:"count_5xx"`
	DeniedCount      *int64     `json:"denied_count"`
	ErrorCount       int64      `json:"error_count"`
	Histogram        []byte     `json:"histogram"`
	FirstObservedAt  *time.Time `json:"first_observed_at"`
	LastObservedAt   *time.Time `json:"last_observed_at"`
}

type runtimeObservationDayFile struct {
	Version  int                   `json:"version"`
	EpochID  string                `json:"epoch_id"`
	Day      string                `json:"day"`
	Sequence int64                 `json:"sequence"`
	HTTP     runtimeObservationDay `json:"http"`
	SQL      runtimeObservationDay `json:"sql"`
}

type runtimeObservation struct {
	readSlot  chan struct{}
	scan      func(context.Context, Config, string, string) (map[string]runtimeObservationTotal, error)
	openRoot  func(Config, bool) (*os.Root, error)
	writeJSON func(*os.Root, string, any) error
	persisted map[string]int64
	mu        sync.Mutex
	flushMu   sync.Mutex
	config    Config
	root      *os.Root
	epoch     runtimeObservationEpoch
	closed    bool
	stopOnce  sync.Once
	stopDone  chan struct{}
	stopErr   error
	id        string
	started   bool
	stopped   bool
	sequence  int64
	gap       bool
	days      map[string]runtimeObservationDay
	cancel    context.CancelFunc
	done      chan struct{}
}

type runtimeObservationInternal struct{}

var runtimeHistogramBounds = func() []float64 {
	b := make([]float64, 127)
	for i := range b {
		b[i] = math.Pow(1.1, float64(i))
	}
	return b
}()

func newRuntimeObservation(c Config) *runtimeObservation {
	return &runtimeObservation{config: c, days: map[string]runtimeObservationDay{}, stopDone: make(chan struct{}), readSlot: make(chan struct{}, 1), scan: scanRuntimeObservations, openRoot: openRuntimeObservationRoot, writeJSON: writeRuntimeObservationJSON, persisted: map[string]int64{}}
}

// Trace never calls fc: SQL, bind variables, row contents and raw errors are
// neither expanded nor retained. Info/Warn/Error deliberately accept nothing.
type runtimeObservationLogger struct{ observer *runtimeObservation }

func (l runtimeObservationLogger) LogMode(logger.LogLevel) logger.Interface { return l }
func (runtimeObservationLogger) Info(context.Context, string, ...any)       {}
func (runtimeObservationLogger) Warn(context.Context, string, ...any)       {}
func (runtimeObservationLogger) Error(context.Context, string, ...any)      {}
func (l runtimeObservationLogger) Trace(ctx context.Context, begin time.Time, _ func() (string, int64), err error) {
	if ctx.Value(runtimeObservationInternal{}) != nil {
		return
	}
	l.observer.observe("SQL", 0, time.Since(begin), now(), err != nil && !errors.Is(err, gorm.ErrRecordNotFound))
}

func (a *App) StartRuntimeObservation(ctx context.Context) error {
	if a == nil || a.runtimeObservation == nil {
		return errors.New("RUNTIME_OBSERVATION_UNAVAILABLE")
	}
	o := a.runtimeObservation
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.started && !o.stopped {
		return nil
	}
	if o.stopped {
		return errors.New("RUNTIME_OBSERVATION_STOPPED")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if o.config.SharedNASRoot == "" {
		return errors.New("RUNTIME_OBSERVATION_NAS_UNAVAILABLE")
	}
	id := newID()
	o.epoch = runtimeObservationEpoch{Version: 1, ID: id, StartedAt: now()}
	o.id, o.started = id, true
	workerCtx, cancel := context.WithCancel(ctx)
	o.cancel, o.done = cancel, make(chan struct{})
	go func() {
		defer close(o.done)
		initial, cancel := context.WithTimeout(workerCtx, 3*time.Second)
		_ = o.flush(initial, false)
		cancel()
		ticker := time.NewTicker(10 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-workerCtx.Done():
				return
			case <-ticker.C:
				flushCtx, cancel := context.WithTimeout(workerCtx, 3*time.Second)
				_ = o.flush(flushCtx, false)
				cancel()
			}
		}
	}()
	return nil
}

func (a *App) StopRuntimeObservation(ctx context.Context) error {
	if a == nil || a.runtimeObservation == nil {
		return nil
	}
	o := a.runtimeObservation
	o.mu.Lock()
	if !o.started {
		o.mu.Unlock()
		return nil
	}
	o.stopped = true
	cancel, done := o.cancel, o.done
	o.mu.Unlock()
	o.stopOnce.Do(func() {
		go func() {
			if cancel != nil {
				cancel()
			}
			if done != nil {
				<-done
			}
			err := ctx.Err()
			if err == nil {
				err = o.flush(ctx, true)
			}
			if o.root != nil {
				_ = o.root.Close()
			}
			o.mu.Lock()
			o.closed = true
			o.stopErr = err
			o.mu.Unlock()
			close(o.stopDone)
		}()
	})
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-o.stopDone:
		o.mu.Lock()
		err := o.stopErr
		o.mu.Unlock()
		return err
	}
}

func (a *App) ObserveRuntimeHTTP(status int, elapsed time.Duration, completedAt time.Time) {
	if a == nil || a.runtimeObservation == nil {
		return
	}
	a.runtimeObservation.observe("HTTP", status, elapsed, completedAt, false)
}

func (o *runtimeObservation) observe(kind string, status int, elapsed time.Duration, at time.Time, failed bool) {
	if o == nil {
		return
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	if !o.started || o.stopped {
		return
	}
	at = at.UTC().Truncate(time.Microsecond)
	if elapsed < 0 || at.IsZero() || at.After(now()) || at.Before(now().AddDate(0, 0, -90)) {
		o.gap = true
		return
	}
	day := at.In(auditShanghai).Format(time.DateOnly)
	cutoff := now().AddDate(0, 0, -90).In(auditShanghai).Format(time.DateOnly)
	for key, value := range o.days {
		if value.Day < cutoff {
			delete(o.days, key)
		}
	}
	key := day + kind
	d := o.days[key]
	if d.Count >= maxTimingMilliseconds {
		o.gap = true
		return
	}
	if d.Histogram == nil {
		d = runtimeObservationDay{EpochID: o.id, Day: day, Kind: kind, HistogramVersion: runtimeHistogramVersion, Histogram: make([]byte, 128*8)}
		d.DeniedCount = new(int64)
	}
	i := sort.SearchFloat64s(runtimeHistogramBounds, float64(elapsed)/float64(time.Millisecond))
	n := binary.LittleEndian.Uint64(d.Histogram[i*8:])
	binary.LittleEndian.PutUint64(d.Histogram[i*8:], n+1)
	d.Count++
	if status == 401 || status == 403 {
		n := *d.DeniedCount + 1
		d.DeniedCount = &n
	}
	switch {
	case status >= 200 && status < 300:
		d.Count2xx++
	case status >= 400 && status < 500:
		d.Count4xx++
	case status >= 500 && status < 600:
		d.Count5xx++
	}
	if failed {
		d.ErrorCount++
	}
	stamp := at.UTC()
	if d.FirstObservedAt == nil || stamp.Before(*d.FirstObservedAt) {
		d.FirstObservedAt = &stamp
	}
	if d.LastObservedAt == nil || stamp.After(*d.LastObservedAt) {
		d.LastObservedAt = &stamp
	}
	o.days[key] = d
}

func (o *runtimeObservation) flush(ctx context.Context, stop bool) error {
	o.flushMu.Lock()
	defer o.flushMu.Unlock()
	o.mu.Lock()
	if !o.started {
		o.mu.Unlock()
		return nil
	}
	if o.sequence >= maxTimingMilliseconds {
		o.gap = true
		o.mu.Unlock()
		return errors.New("RUNTIME_OBSERVATION_SEQUENCE_EXHAUSTED")
	}
	o.sequence++
	rows := make([]runtimeObservationDay, 0, len(o.days))
	for _, day := range o.days {
		day.Sequence = o.sequence
		day.Histogram = append([]byte(nil), day.Histogram...)
		rows = append(rows, day)
	}
	id, gap := o.id, o.gap
	o.mu.Unlock()
	stamp := now()
	err := func() error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := o.initializeNAS(ctx); err != nil {
			return err
		}
		byDay := map[string]runtimeObservationDayFile{}
		for _, row := range rows {
			frame, ok := byDay[row.Day]
			if !ok {
				empty := func(kind string) runtimeObservationDay {
					return runtimeObservationDay{EpochID: id, Day: row.Day, Kind: kind, Sequence: row.Sequence, HistogramVersion: 1, Histogram: make([]byte, 128*8), DeniedCount: new(int64)}
				}
				frame = runtimeObservationDayFile{Version: 1, EpochID: id, Day: row.Day, Sequence: row.Sequence, HTTP: empty("HTTP"), SQL: empty("SQL")}
			}
			if row.Kind == "HTTP" {
				frame.HTTP = row
			} else {
				frame.SQL = row
			}
			byDay[row.Day] = frame
		}
		for day, frame := range byDay {
			total := frame.HTTP.Count + frame.SQL.Count
			if o.persisted[day] == total {
				continue
			}
			if err := ctx.Err(); err != nil {
				return err
			}
			if err := o.writeJSON(o.root, day+".json", frame); err != nil {
				return err
			}
			o.persisted[day] = total
		}
		epoch := o.epoch
		epoch.Sequence = o.sequence
		epoch.LastFlushedAt = &stamp
		epoch.GapDetected = gap
		if stop {
			epoch.StoppedAt = &stamp
			epoch.CleanStop = true
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		return o.writeJSON(o.root, "epoch.json", epoch)
	}()
	if err != nil {
		o.mu.Lock()
		o.gap = true
		o.mu.Unlock()
	}
	return err
}

// An unpublished directory is never a source. Only rename after epoch.json
// is durable exposes the epoch to readers; a failed initialization can retry.
func (o *runtimeObservation) initializeNAS(ctx context.Context) error {
	if o.root != nil {
		return nil
	}
	base, err := o.openRoot(o.config, true)
	if err != nil {
		return err
	}
	defer base.Close()
	if err := ctx.Err(); err != nil {
		return err
	}
	if info, err := base.Lstat(o.id); err == nil {
		if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return errors.New("RUNTIME_OBSERVATION_UNSAFE_DIRECTORY")
		}
		root, err := base.OpenRoot(o.id)
		if err != nil {
			return err
		}
		var epoch runtimeObservationEpoch
		if err := readRuntimeObservationJSON(root, "epoch.json", &epoch); err != nil || epoch.ID != o.id {
			root.Close()
			return errors.New("RUNTIME_OBSERVATION_INVALID")
		}
		o.root = root
		return nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	pending := ".pending-" + o.id
	if err := base.Mkdir(pending, 0700); err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}
	info, err := base.Lstat(pending)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return errors.New("RUNTIME_OBSERVATION_UNSAFE_DIRECTORY")
	}
	root, err := base.OpenRoot(pending)
	if err != nil {
		return err
	}
	if err := o.writeJSON(root, "epoch.json", o.epoch); err != nil {
		root.Close()
		return err
	}
	if err := ctx.Err(); err != nil {
		root.Close()
		return err
	}
	if err := base.Rename(pending, o.id); err != nil {
		root.Close()
		return err
	}
	o.root = root
	return nil
}

func openRuntimeObservationRoot(c Config, create bool) (*os.Root, error) {
	base, err := openSharedNAS(c)
	if err != nil {
		return nil, errors.New("RUNTIME_OBSERVATION_NAS_UNAVAILABLE")
	}
	defer base.Close()
	if create {
		if err := base.Mkdir(runtimeObservationDirectory, 0700); err != nil && !errors.Is(err, os.ErrExist) {
			return nil, errors.New("RUNTIME_OBSERVATION_DIRECTORY_UNAVAILABLE")
		}
	}
	info, err := base.Lstat(runtimeObservationDirectory)
	if errors.Is(err, os.ErrNotExist) && !create {
		return nil, os.ErrNotExist
	}
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return nil, errors.New("RUNTIME_OBSERVATION_UNSAFE_DIRECTORY")
	}
	return base.OpenRoot(runtimeObservationDirectory)
}

func writeRuntimeObservationJSON(root *os.Root, name string, value any) error {
	if info, err := root.Lstat(name); err == nil {
		if !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
			return errors.New("RUNTIME_OBSERVATION_UNSAFE_FILE")
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return errors.New("RUNTIME_OBSERVATION_FILE_UNAVAILABLE")
	}
	temp := ".tmp-" + newID()
	f, err := root.OpenFile(temp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return errors.New("RUNTIME_OBSERVATION_WRITE_FAILED")
	}
	defer root.Remove(temp)
	err = json.NewEncoder(f).Encode(value)
	if err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err == nil {
		err = closeErr
	}
	if err == nil {
		err = root.Rename(temp, name)
	}
	if err != nil {
		return errors.New("RUNTIME_OBSERVATION_WRITE_FAILED")
	}
	return nil
}

func readRuntimeObservationJSON(root *os.Root, name string, value any) error {
	info, err := root.Lstat(name)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 || info.Size() > 64<<10 {
		return errors.New("RUNTIME_OBSERVATION_UNSAFE_FILE")
	}
	f, err := root.Open(name)
	if err != nil {
		return err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, 64<<10+1))
	if err != nil || len(data) > 64<<10 {
		return errors.New("RUNTIME_OBSERVATION_INVALID")
	}
	if !runtimeObservationRequiredFields(data, value) {
		return errors.New("RUNTIME_OBSERVATION_INVALID")
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(value); err != nil {
		return errors.New("RUNTIME_OBSERVATION_INVALID")
	}
	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		return errors.New("RUNTIME_OBSERVATION_INVALID")
	}
	return nil
}

func runtimeObservationID(id string) bool {
	return len(id) == 32 && strings.IndexFunc(id, func(r rune) bool { return !(r >= '0' && r <= '9' || r >= 'a' && r <= 'f') }) < 0
}

func runtimeObservationRequiredFields(data []byte, value any) bool {
	var fields map[string]json.RawMessage
	if json.Unmarshal(data, &fields) != nil || fields == nil {
		return false
	}
	required := func(m map[string]json.RawMessage, keys []string, nullable map[string]bool) bool {
		for _, key := range keys {
			v, ok := m[key]
			if !ok || (!nullable[key] && bytes.Equal(bytes.TrimSpace(v), []byte("null"))) {
				return false
			}
		}
		return true
	}
	switch value.(type) {
	case *runtimeObservationEpoch:
		return required(fields, []string{"version", "id", "sequence", "started_at", "last_flushed_at", "stopped_at", "clean_stop", "gap_detected"}, map[string]bool{"last_flushed_at": true, "stopped_at": true})
	case *runtimeObservationDayFile:
		if !required(fields, []string{"version", "epoch_id", "day", "sequence", "http", "sql"}, nil) {
			return false
		}
		for _, kind := range []string{"http", "sql"} {
			var row map[string]json.RawMessage
			if json.Unmarshal(fields[kind], &row) != nil || row == nil {
				return false
			}
			if !required(row, []string{"epoch_id", "day", "kind", "sequence", "histogram_version", "count", "count_2xx", "count_4xx", "count_5xx", "denied_count", "error_count", "histogram", "first_observed_at", "last_observed_at"}, map[string]bool{"first_observed_at": true, "last_observed_at": true}) {
				return false
			}
		}
		return true
	}
	return false
}
