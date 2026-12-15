package policy

import (
	"context"
	"sync"
	"time"
)

// One bucket for all response bodies. Limit bursts to 100 ms of traffic.
// A rate change wakes every waiter, including reads started while unlimited.
type bucket struct {
	mu      sync.Mutex
	rate    int64
	tokens  float64
	last    time.Time
	changed chan struct{}
}

func (b *bucket) set(rate int64) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if rate == b.rate {
		return
	}
	if b.changed != nil {
		close(b.changed)
	}
	b.changed = make(chan struct{})
	b.rate = rate
	b.tokens = 0
	b.last = time.Now()
}

func (b *bucket) block(p []byte) []byte {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.rate == 0 {
		return p
	}
	return p[:min(int64(len(p)), max(1, b.rate/20))]
}

func (b *bucket) wait(ctx context.Context, n int) error {
	remaining := float64(n)
	for remaining > 0 {
		if err := ctx.Err(); err != nil {
			return err
		}
		b.mu.Lock()
		if b.rate == 0 {
			b.mu.Unlock()
			return nil
		}
		now := time.Now()
		rate := float64(b.rate)
		burst := max(1, rate/10)
		b.tokens = min(burst, b.tokens+now.Sub(b.last).Seconds()*rate)
		b.last = now
		cost := min(remaining, burst)
		if b.tokens >= cost {
			b.tokens -= cost
			remaining -= cost
			b.mu.Unlock()
			continue
		}
		delay := time.Duration((cost - b.tokens) / rate * float64(time.Second))
		changed := b.changed
		b.mu.Unlock()
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case <-changed:
			timer.Stop()
		case <-timer.C:
		}
	}
	return nil
}
