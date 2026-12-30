package store

import (
	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/ot"
)

// Row is an arbitrary JSON object record.
type Row = map[string]any

// User mirrors server/store.ts User DTO.
type User struct {
	ID          string  `json:"id"`
	Handle      string  `json:"handle"`
	DisplayName string  `json:"displayName"`
	AvatarURL   *string `json:"avatarUrl"`
	SiteRole    string  `json:"siteRole"`
	CreatedAt   *string `json:"createdAt"`
}

// Person omits siteRole and createdAt (used in user search, roster, invitations).
type Person struct {
	ID          string  `json:"id"`
	Handle      string  `json:"handle"`
	DisplayName string  `json:"displayName"`
	AvatarURL   *string `json:"avatarUrl"`
}

func (u User) AsPerson() Person {
	return Person{ID: u.ID, Handle: u.Handle, DisplayName: u.DisplayName, AvatarURL: u.AvatarURL}
}

// Actor represents an authenticated web session, API token, embed session, or remote mount.
type Actor struct {
	User               User
	TokenID            string
	TokenDeviceID      string
	AgentProfileID     string
	TokenAccess        string // "", "read", or "write"
	TokenAdminRead     bool
	TokenAllowedScopes []string // nil means unrestricted
	DisplayName        string
	Avatar             string
	MountGrantID       string
	MountSpaceID       string
	MountPeerOrigin    string
}

func (a Actor) AsAuthor() string {
	if a.DisplayName != "" {
		return a.DisplayName
	}
	return a.User.DisplayName
}

func (a Actor) ToCollab() collab.Actor {
	return collab.Actor{
		UserID:             a.User.ID,
		Author:             a.AsAuthor(),
		TokenAccess:        a.TokenAccess,
		TokenAllowedScopes: a.TokenAllowedScopes,
	}
}

// KnowledgeBase metadata row.
type KnowledgeBase struct {
	HomePageID  string        `json:"homePageId"`
	Description string        `json:"description"`
	Archived    bool          `json:"archived"`
	Sort        string        `json:"sort"`
	Revision    int           `json:"revision"`
	CreatedAt   string        `json:"createdAt"`
	Storage     *QuotaSummary `json:"storage,omitempty"`
}

type QuotaSummary struct {
	Used  int64 `json:"used"`
	Limit int64 `json:"limit"`
	Over  int64 `json:"over"`
}

type QuotaDetail struct {
	Used   int64  `json:"used"`
	Limit  int64  `json:"limit"`
	Source string `json:"source"`
	Over   int64  `json:"over"`
}

type SpaceSummary struct {
	SpaceID          string         `json:"spaceId"`
	Name             string         `json:"name"`
	Role             string         `json:"role"`
	CanInvite        bool           `json:"canInvite"`
	CanManageRoles   bool           `json:"canManageRoles"`
	CanRemoveMembers bool           `json:"canRemoveMembers"`
	CanLeave         bool           `json:"canLeave"`
	KnowledgeBase    *KnowledgeBase `json:"knowledgeBase,omitempty"`
}

// RecordRow aliases ot.RecordRow so Store and OT share zero-copy block slices.
type RecordRow = ot.RecordRow

// RecordsDelta is the incremental sync payload for `/api/records/:scope/:collection?after=...`.
type RecordsDelta struct {
	Latest  int64       `json:"latest"`
	Epoch   string      `json:"epoch"`
	Reset   bool        `json:"reset,omitempty"`
	Rows    []RecordRow `json:"rows"`
	Deleted []string    `json:"deleted"`
}

// Write matches server/store.ts writeSchema.
type Write struct {
	Scope      string `json:"scope"`
	Collection string `json:"collection"`
	ID         string `json:"id"`
	Action     string `json:"action"` // "put" | "patch" | "delete"
	Value      Row    `json:"value,omitempty"`
	Patch      Row    `json:"patch,omitempty"`
	Base       Row    `json:"base,omitempty"`
}

type BatchResult struct {
	Writes      []Row                       `json:"writes"`
	PageResults []collab.PageOpCommitResult `json:"pageResults"`
}

// DocumentSnapshot matches src/collaboration/protocol.ts DocumentSnapshot.
type DocumentSnapshot struct {
	Scope        string          `json:"scope"`
	PageID       string          `json:"pageId"`
	Generation   string          `json:"generation"`
	Epoch        string          `json:"epoch"`
	Seq          int64           `json:"seq"`
	PrunedBefore int64           `json:"prunedBefore"`
	Revision     string          `json:"revision"`
	CanEdit      bool            `json:"canEdit"`
	Records      SnapshotRecords `json:"records"`
}

type SnapshotRecords struct {
	Page   Row         `json:"page"`
	Blocks []RecordRow `json:"blocks"`
}

type FileUploadLimits struct {
	MaxFileBytes        int64 `json:"maxFileBytes"`
	ChunkThresholdBytes int64 `json:"chunkThresholdBytes"`
	PartSizeBytes       int64 `json:"partSizeBytes"`
}

type FileMeta struct {
	Scope     string `json:"scope"`
	Path      string `json:"path"`
	Type      string `json:"type"`
	Size      int64  `json:"size"`
	Hash      string `json:"hash"`
	CreatedAt string `json:"createdAt,omitempty"`
	Location  string `json:"-"`
}
