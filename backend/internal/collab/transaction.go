package collab

import (
	"database/sql"
	"encoding/json"
	"slices"
	"sync"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

type listeners[T any] struct {
	mu  sync.Mutex
	set map[*func(T)]struct{}
}

func (l *listeners[T]) add(fn func(T)) func() {
	l.mu.Lock()
	if l.set == nil {
		l.set = make(map[*func(T)]struct{})
	}
	l.set[&fn] = struct{}{}
	l.mu.Unlock()
	return func() { l.mu.Lock(); delete(l.set, &fn); l.mu.Unlock() }
}

func (l *listeners[T]) emit(value T) {
	l.mu.Lock()
	callbacks := make([]func(T), 0, len(l.set))
	for fn := range l.set {
		callbacks = append(callbacks, *fn)
	}
	l.mu.Unlock()
	for _, fn := range callbacks {
		fn(value)
	}
}

func (s *CollaborationStore) OnCommit(fn func(CommitNotification)) func() { return s.commits.add(fn) }
func (s *CollaborationStore) OnPermissionChange(fn func(PermissionChangeFilter)) func() {
	return s.permissions.add(fn)
}
func (s *CollaborationStore) NotifyPermissionChange(f PermissionChangeFilter) { s.permissions.emit(f) }
func (s *CollaborationStore) NotifyScopeDelta(scope string) {
	s.commits.emit(CommitNotification{Scopes: []string{scope}, RawScopes: []string{scope}})
}
func (s *CollaborationStore) NotifyRemoved(scope string, pageIDs []string) {
	if len(pageIDs) == 0 {
		return
	}
	n := CommitNotification{Scopes: []string{scope}}
	for _, id := range pageIDs {
		n.Events = append(n.Events, DocumentEvent{Type: "removed", Scope: scope, PageID: id})
	}
	s.commits.emit(n)
}

// Batch is transaction-local. Calling code can use Tx for ordinary writes
// and request bookkeeping. On rollback all pending notifications disappear.
type Batch struct {
	Tx          *sql.Tx
	store       *CollaborationStore
	pending     CommitNotification
	eventIndex  map[documentKey]int
	permissions []PermissionChangeFilter
}

// Transaction preserves commit order through notification delivery. Listeners
// run after the outer transaction releases SQLite's sole connection. They may
// read the store but must not synchronously start another write transaction.
func (s *CollaborationStore) Transaction(requestID string, fn func(*Batch) error) error {
	s.writes.Lock()
	defer s.writes.Unlock()
	b := &Batch{store: s, pending: CommitNotification{RequestID: requestID}, eventIndex: map[documentKey]int{}}
	err := s.callbacks.Transaction(func(tx *sql.Tx) error {
		b.Tx = tx
		if err := fn(b); err != nil {
			return err
		}
		// Take reset revisions after all raw writes, before another writer can
		// change the page. Ordinary op events already carry their revision.
		for i, e := range b.pending.Events {
			if e.Type != "reset" {
				continue
			}
			records, err := loadRecords(tx, e.Scope, e.PageID)
			if err != nil {
				return err
			}
			if visible(records.Page, e.Scope) {
				b.pending.Events[i].Revision = s.revision(records)
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	for _, f := range b.permissions {
		s.NotifyPermissionChange(f)
	}
	if len(b.pending.Scopes) > 0 {
		s.commits.emit(b.pending)
	}
	return nil
}

func unique(list []string, value string) []string {
	if !slices.Contains(list, value) {
		list = append(list, value)
	}
	return list
}

func (b *Batch) NotifyPermissionChange(f PermissionChangeFilter) {
	b.permissions = append(b.permissions, f)
}

func (b *Batch) NoteScope(scope string) {
	b.pending.Scopes = unique(b.pending.Scopes, scope)
	b.pending.RawScopes = unique(b.pending.RawScopes, scope)
}

func (b *Batch) recordEvent(event DocumentEvent) {
	b.pending.Scopes = unique(b.pending.Scopes, event.Scope)
	key := documentKey{event.Scope, event.PageID}
	if i, ok := b.eventIndex[key]; ok {
		prior := b.pending.Events[i]
		if event.Type == "op" {
			if prior.Type == "reset" {
				event.Type, event.Ops = "reset", nil
			} else {
				event.Ops = append(prior.Ops, event.Ops...)
			}
		}
		b.pending.Events[i] = event
		return
	}
	b.eventIndex[key] = len(b.pending.Events)
	b.pending.Events = append(b.pending.Events, event)
}

func (b *Batch) Reset(scope, pageID string) (string, error) {
	if _, err := b.Tx.Exec("DELETE FROM collaboration_ops WHERE scope=? AND page_id=?", scope, pageID); err != nil {
		return "", err
	}
	return b.rotate(scope, pageID)
}

func (b *Batch) rotate(scope, pageID string) (string, error) {
	epoch := httpx.NewUUID()
	_, err := b.Tx.Exec(`INSERT INTO collaboration_pages(scope,page_id,epoch,seq,pruned_before) VALUES(?,?,?,0,0)
 ON CONFLICT(scope,page_id) DO UPDATE SET epoch=excluded.epoch,seq=0,pruned_before=0`, scope, pageID, epoch)
	if err != nil {
		return "", err
	}
	b.recordEvent(DocumentEvent{Type: "reset", Scope: scope, PageID: pageID, Epoch: epoch, Generation: epoch})
	return epoch, nil
}

func (b *Batch) DeletePages(scope string, pageIDs []string) error {
	return b.removePages(scope, pageIDs, "")
}

func (b *Batch) MigrateScope(from, to string, pageIDs []string) error {
	if from == to {
		return nil
	}
	return b.removePages(from, pageIDs, to)
}

// Bind all IDs without approaching SQLite's parameter limit. A migration
// discards any old log at the destination as well, then starts a new epoch.
func (b *Batch) removePages(from string, pageIDs []string, destination string) error {
	if len(pageIDs) == 0 {
		return nil
	}
	ids, err := json.Marshal(pageIDs)
	if err != nil {
		return err
	}
	const byID = " AND page_id IN (SELECT value FROM json_each(?))"
	if _, err = b.Tx.Exec("DELETE FROM collaboration_ops WHERE scope IN (?,?)"+byID, from, destination, string(ids)); err != nil {
		return err
	}
	if _, err = b.Tx.Exec("DELETE FROM collaboration_pages WHERE scope=?"+byID, from, string(ids)); err != nil {
		return err
	}
	for _, id := range pageIDs {
		b.recordEvent(DocumentEvent{Type: "removed", Scope: from, PageID: id})
		if destination != "" {
			if _, err := b.rotate(destination, id); err != nil {
				return err
			}
		}
	}
	return nil
}

// HandleRawPageMutation takes the final action per page in the transaction.
// Creating a page and its initial blocks does not allocate a cursor row.
func (b *Batch) HandleRawPageMutation(scope, pageID, action string) error {
	b.NoteScope(scope)
	switch action {
	case "created":
		return nil
	case "updated":
		_, err := b.Reset(scope, pageID)
		return err
	case "deleted":
		return b.DeletePages(scope, []string{pageID})
	default:
		return httpx.Fail(400, "无效的页面操作。", "bad_request")
	}
}
