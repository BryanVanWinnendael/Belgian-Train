package main

import (
	"encoding/binary"
	"errors"
	"math"
	"path/filepath"
)

// Same format as scripts/lib/geometry/codec.ts: data/cache/geometry.bin is written by the data scripts too.

const (
	cacheMagic   = 0x42544731 // "BTG1"
	cacheVersion = 2          // 2: routes keep left, so v1 caches (both directions on one track) are re-routed
)

func geometryCachePath(dataDir string) string { return filepath.Join(dataDir, "cache", "geometry.bin") }

type writer struct{ buf []byte }

func (w *writer) u8(v uint8)    { w.buf = append(w.buf, v) }
func (w *writer) u16(v uint16)  { w.buf = binary.LittleEndian.AppendUint16(w.buf, v) }
func (w *writer) u32(v uint32)  { w.buf = binary.LittleEndian.AppendUint32(w.buf, v) }
func (w *writer) f32(v float64) { w.u32(math.Float32bits(float32(v))) }
func (w *writer) f64(v float64) { w.buf = binary.LittleEndian.AppendUint64(w.buf, math.Float64bits(v)) }
func (w *writer) str(s string) error {
	if len(s) > 0xffff {
		return errors.New("geometry cache string too long")
	}
	w.u16(uint16(len(s)))
	w.buf = append(w.buf, s...)
	return nil
}

var errTruncated = errors.New("geometry cache is truncated")

type reader struct {
	buf []byte
	off int
	err error
}

func (r *reader) take(n int) []byte {
	if r.err != nil || r.off+n > len(r.buf) {
		r.err = errTruncated
		return make([]byte, n)
	}
	b := r.buf[r.off : r.off+n]
	r.off += n
	return b
}
func (r *reader) u8() uint8    { return r.take(1)[0] }
func (r *reader) u16() uint16  { return binary.LittleEndian.Uint16(r.take(2)) }
func (r *reader) u32() uint32  { return binary.LittleEndian.Uint32(r.take(4)) }
func (r *reader) f32() float64 { return float64(math.Float32frombits(r.u32())) }
func (r *reader) f64() float64 { return math.Float64frombits(binary.LittleEndian.Uint64(r.take(8))) }
func (r *reader) str() string  { return string(r.take(int(r.u16()))) }

// encodeGeometryCache writes segments and no trips (the TS server never stores trips either).
func encodeGeometryCache(segments []*SegmentGeometry) ([]byte, error) {
	w := &writer{buf: make([]byte, 0, 1<<20)}
	w.u32(cacheMagic)
	w.u8(cacheVersion)
	w.u32(uint32(len(segments)))
	for _, s := range segments {
		if err := w.str(s.ID); err != nil {
			return nil, err
		}
		if s.Approximate {
			w.u8(1)
		} else {
			w.u8(0)
		}
		w.f64(s.LengthM)
		w.u32(uint32(len(s.Points)))
		for _, p := range s.Points {
			w.f32(p.Lon)
			w.f32(p.Lat)
		}
		w.u32(uint32(len(s.CumulativeM)))
		for _, c := range s.CumulativeM {
			w.f64(c)
		}
	}
	w.u32(0) // trips
	return w.buf, nil
}

// decodeGeometryCache reads the segments; stored trips (none in practice) are skipped.
func decodeGeometryCache(buf []byte) (map[string]*SegmentGeometry, error) {
	r := &reader{buf: buf}
	if r.u32() != cacheMagic {
		return nil, errors.New("geometry cache has the wrong magic bytes")
	}
	if r.u8() != cacheVersion {
		return nil, errors.New("geometry cache version is not supported")
	}
	count := int(r.u32())
	segments := make(map[string]*SegmentGeometry, min(count, 1<<20))
	for i := 0; i < count && r.err == nil; i++ {
		s := &SegmentGeometry{ID: r.str()}
		s.Approximate = r.u8() == 1
		s.LengthM = r.f64()
		n := int(r.u32())
		if r.off+n*8 > len(buf) {
			return nil, errTruncated
		}
		s.Points = make([]GeoPoint, n)
		for k := range s.Points {
			s.Points[k] = GeoPoint{Lon: r.f32(), Lat: r.f32()}
		}
		m := int(r.u32())
		if r.off+m*8 > len(buf) {
			return nil, errTruncated
		}
		s.CumulativeM = make([]float64, m)
		for k := range s.CumulativeM {
			s.CumulativeM[k] = r.f64()
		}
		segments[s.ID] = s
	}
	if r.err != nil {
		return nil, r.err
	}
	return segments, nil
}
