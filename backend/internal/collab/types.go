// Package collab commits semantic page operations to SQLite and delivers
// authorized updates to WebSocket subscribers. It does not own the database.
package collab

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"sync"

	"github.com/liu-zhengdong/heinote/backend/internal/ot"
)

const DefaultEpoch = "1"
const opsSinceLimit = 500

type Actor struct {
	UserID, Author, TokenAccess string
	TokenAllowedScopes          []string // nil means unrestricted
}

type StoreCallbacks struct {
	// Use Store.Transaction so raw writes, page ops, request deduplication
	// and quota checks share the same commit/rollback decision.
	Transaction func(func(*sql.Tx) error) error
	Revision    func(ot.Record, []ot.RecordRow) string
	Validate    func(collection string, row ot.Record) error
}

type PageMeta struct {
	Epoch        string `json:"epoch"`
	Seq          int64  `json:"seq"`
	PrunedBefore int64  `json:"prunedBefore"`
}

type DocumentSnapshot struct {
	Scope  string `json:"scope"`
	PageID string `json:"pageId"`
	PageMeta
	Generation string     `json:"generation"`
	Revision   string     `json:"revision"`
	CanEdit    bool       `json:"canEdit"`
	Records    ot.Records `json:"records"`
}

type LoggedOps struct {
	Seq       int64       `json:"seq"`
	Epoch     string      `json:"epoch"`
	RequestID string      `json:"requestId,omitempty"`
	ActorID   string      `json:"actorId,omitempty"`
	Ops       []ot.PageOp `json:"ops"`
}

type OpsSinceResponse struct {
	Scope  string `json:"scope"`
	PageID string `json:"pageId"`
	PageMeta
	Reset bool        `json:"reset,omitempty"`
	Ops   []LoggedOps `json:"ops"`
}

type FallbackField struct {
	Base ot.RichText `json:"base"`
	Next ot.RichText `json:"next"`
}

type PageOpSubmission struct {
	Scope          string                   `json:"scope"`
	PageID         string                   `json:"pageId"`
	Epoch          string                   `json:"epoch"`
	BaseSeq        int64                    `json:"baseSeq"`
	Ops            []ot.PageOp              `json:"ops"`
	FallbackFields map[string]FallbackField `json:"fallbackFields,omitempty"`
}

// Missing and null baseSeq are not a request to replay from sequence zero.
func (s *PageOpSubmission) UnmarshalJSON(data []byte) error {
	type plain PageOpSubmission
	var wire struct {
		plain
		BaseSeq *int64 `json:"baseSeq"`
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&wire); err != nil {
		return err
	}
	if wire.BaseSeq == nil {
		return errors.New("缺少协作序号")
	}
	*s = PageOpSubmission(wire.plain)
	s.BaseSeq = *wire.BaseSeq
	return s.validate()
}

type PageOpCommitResult struct {
	Scope    string            `json:"scope"`
	PageID   string            `json:"pageId"`
	Epoch    string            `json:"epoch"`
	Seq      int64             `json:"seq"`
	Revision string            `json:"revision"`
	Ops      []ot.PageOp       `json:"ops"`
	Orphaned []ot.OrphanedText `json:"orphaned"`
}

type PageOpTouch struct {
	Scope, PageID   string
	Targets, Labels []string
}

type AppliedPageOpsOutcome struct {
	Results       []PageOpCommitResult
	Touches       []PageOpTouch
	TouchedScopes map[string]bool
}

type DocumentEvent struct {
	Type       string      `json:"type"`
	Scope      string      `json:"scope"`
	PageID     string      `json:"pageId"`
	Epoch      string      `json:"epoch,omitempty"`
	Generation string      `json:"generation,omitempty"`
	Seq        int64       `json:"seq"`
	Revision   string      `json:"revision,omitempty"`
	Ops        []ot.PageOp `json:"ops,omitempty"`
}

type CommitNotification struct {
	RequestID         string
	Events            []DocumentEvent
	Scopes, RawScopes []string
}

type PermissionChangeFilter struct {
	Scope, UserID, SessionHash, TokenID string
}

type documentKey struct{ scope, pageID string }

type CollaborationStore struct {
	db          *sql.DB
	callbacks   StoreCallbacks
	writes      sync.Mutex
	commits     listeners[CommitNotification]
	permissions listeners[PermissionChangeFilter]
}

func NewStore(db *sql.DB, callbacks StoreCallbacks) *CollaborationStore {
	return &CollaborationStore{db: db, callbacks: callbacks}
}
