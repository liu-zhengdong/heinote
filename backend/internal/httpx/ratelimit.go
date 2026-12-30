package httpx

import (
	"sync"
	"time"
)

// BoundedRateLimiter is a thread-safe sliding-window rate limiter matching server/rate-limit.ts.
type BoundedRateLimiter struct {
	mu         sync.Mutex
	windowMs   int64
	max        int
	maxEntries int
	buckets    map[string][]int64
	order      []string
}

func NewBoundedRateLimiter(window time.Duration, max int, maxEntries ...int) *BoundedRateLimiter {
	capEntries := 10_000
	if len(maxEntries) > 0 && maxEntries[0] > 64 {
		capEntries = maxEntries[0]
	}
	return &BoundedRateLimiter{
		windowMs:   window.Milliseconds(),
		max:        max,
		maxEntries: capEntries,
		buckets:    make(map[string][]int64),
	}
}

func (l *BoundedRateLimiter) pruneLocked(key string, now int64) []int64 {
	existing, ok := l.buckets[key]
	if !ok {
		return nil
	}
	cutoff := now - l.windowMs
	first := 0
	for first < len(existing) && existing[first] <= cutoff {
		first++
	}
	if first >= len(existing) {
		delete(l.buckets, key)
		return nil
	}
	if first > 0 {
		existing = existing[first:]
		l.buckets[key] = existing
	}
	return existing
}

func (l *BoundedRateLimiter) ensureCapacityLocked(now int64) {
	if len(l.buckets) < l.maxEntries {
		return
	}
	cutoff := now - l.windowMs
	for k, ts := range l.buckets {
		if len(ts) == 0 || ts[len(ts)-1] <= cutoff {
			delete(l.buckets, k)
		}
	}
	for len(l.buckets) >= l.maxEntries && len(l.order) > 0 {
		oldest := l.order[0]
		l.order = l.order[1:]
		delete(l.buckets, oldest)
	}
}

func (l *BoundedRateLimiter) Allowed(key string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.pruneLocked(key, time.Now().UnixMilli())) < l.max
}

func (l *BoundedRateLimiter) Record(key string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now().UnixMilli()
	kept := l.pruneLocked(key, now)
	if len(kept) == 0 {
		l.ensureCapacityLocked(now)
		l.order = append(l.order, key)
	}
	l.buckets[key] = append(kept, now)
}

func (l *BoundedRateLimiter) Hit(key string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now().UnixMilli()
	kept := l.pruneLocked(key, now)
	if len(kept) >= l.max {
		return false
	}
	if len(kept) == 0 {
		l.ensureCapacityLocked(now)
		l.order = append(l.order, key)
	}
	l.buckets[key] = append(kept, now)
	return true
}

func (l *BoundedRateLimiter) Consume(key, message string) error {
	if !l.Hit(key) {
		if message == "" {
			message = "请求过于频繁，请稍后再试。"
		}
		return Fail(429, message, "rate_limited")
	}
	return nil
}

func (l *BoundedRateLimiter) Delete(key string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.buckets, key)
}

func (l *BoundedRateLimiter) DeleteWhere(pred func(key string) bool) map[string]int {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now().UnixMilli()
	removed := make(map[string]int)
	for k := range l.buckets {
		if !pred(k) {
			continue
		}
		active := len(l.pruneLocked(k, now))
		delete(l.buckets, k)
		if active > 0 {
			removed[k] = active
		}
	}
	return removed
}

func (l *BoundedRateLimiter) Release(key string, count int) {
	if count <= 0 {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now().UnixMilli()
	kept := l.pruneLocked(key, now)
	if len(kept) == 0 {
		return
	}
	if count >= len(kept) {
		delete(l.buckets, key)
		return
	}
	l.buckets[key] = kept[:len(kept)-count]
}
