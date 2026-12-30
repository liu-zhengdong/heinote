package core

import (
	"bytes"
	"encoding/json"
	"math"
	"strings"
)

// Constants mirrored from schema.ts.
const (
	MentionChar = "\u2063"

	BlockOrderStep    = 1024
	RowOrderStep      = 1024
	MaxTableColumns   = 20
	MaxTableRows      = 200
	TableByteBudget   = 96 * 1024
	TablePageWidth    = 708
	TableColMinWidth  = 48
	TableColMaxWidth  = 1200
	TableColFallback  = 120
	HistoryCoalesceMS = 5 * 60 * 1000
	HistoryBudgetByte = 10 * 1024 * 1024
	MaxStatusOptions  = 100
	MaxRowImages      = 50
	TitleColumn       = "name"
	PersonalPlane     = "personal"
)

// Row represents a generic JSON object record matching store.Row.
type Row = map[string]any

// ColorNames are Notion's nine content colors in canonical order.
var ColorNames = []string{
	"gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink", "red",
}

var colorNameSet = func() map[string]struct{} {
	m := make(map[string]struct{}, len(ColorNames))
	for _, c := range ColorNames {
		m[c] = struct{}{}
	}
	return m
}()

// IsColorName reports whether value is one of the 9 base color names.
func IsColorName(value string) bool {
	_, ok := colorNameSet[value]
	return ok
}

// IsContentColor reports whether value is a valid content color (base or _background).
func IsContentColor(value string) bool {
	if value == "" {
		return false
	}
	base := strings.TrimSuffix(value, "_background")
	return IsColorName(base)
}

// NormalizeTodoColor returns value if it is a valid ColorName, else empty string.
func NormalizeTodoColor(value string) string {
	if IsColorName(value) {
		return value
	}
	return ""
}

// StoredFile mirrors BlockRecord["file"] from schema.ts.
type StoredFile struct {
	Path     string   `json:"path"`
	Owner    string   `json:"owner"`
	Space    string   `json:"space,omitempty"`
	Name     string   `json:"name"`
	Size     int      `json:"size"`
	Type     string   `json:"type"`
	Width    *int     `json:"width,omitempty"`
	Height   *int     `json:"height,omitempty"`
	Duration *float64 `json:"duration,omitempty"`
	Preview  string   `json:"preview,omitempty"`
}

// InlineMarks mirrors src/core/types.ts InlineMarks.
type InlineMarks struct {
	Bold      bool   `json:"bold,omitempty"`
	Italic    bool   `json:"italic,omitempty"`
	Underline bool   `json:"underline,omitempty"`
	Strike    bool   `json:"strike,omitempty"`
	Code      bool   `json:"code,omitempty"`
	Link      string `json:"link,omitempty"`
	Color     string `json:"color,omitempty"`
}

// IsEmpty reports whether no mark is set.
func (m *InlineMarks) IsEmpty() bool {
	if m == nil {
		return true
	}
	return !m.Bold && !m.Italic && !m.Underline && !m.Strike && !m.Code && m.Link == "" && m.Color == ""
}

// Equal reports exact mark equality.
func (m *InlineMarks) Equal(other *InlineMarks) bool {
	if m.IsEmpty() && other.IsEmpty() {
		return true
	}
	if m.IsEmpty() != other.IsEmpty() {
		return false
	}
	return *m == *other
}

// Clone returns a shallow copy or nil if empty.
func (m *InlineMarks) Clone() *InlineMarks {
	if m.IsEmpty() {
		return nil
	}
	cp := *m
	return &cp
}

// Mention mirrors src/core/types.ts Mention union.
type Mention struct {
	Kind       string      `json:"kind"`
	PageID     string      `json:"page_id,omitempty"`
	Expanded   bool        `json:"expanded,omitempty"`
	Locked     bool        `json:"locked,omitempty"`
	View       string      `json:"view,omitempty"`
	Date       string      `json:"date,omitempty"`
	Expression string      `json:"expression,omitempty"`
	File       *StoredFile `json:"file,omitempty"`
	Width      *int        `json:"width,omitempty"`
	Display    string      `json:"display,omitempty"`
}

// Clone deep-copies a Mention.
func (m *Mention) Clone() *Mention {
	if m == nil {
		return nil
	}
	cp := *m
	if m.File != nil {
		f := *m.File
		if m.File.Width != nil {
			w := *m.File.Width
			f.Width = &w
		}
		if m.File.Height != nil {
			h := *m.File.Height
			f.Height = &h
		}
		if m.File.Duration != nil {
			d := *m.File.Duration
			f.Duration = &d
		}
		cp.File = &f
	}
	if m.Width != nil {
		w := *m.Width
		cp.Width = &w
	}
	return &cp
}

// InlineRun mirrors src/core/types.ts InlineRun.
type InlineRun struct {
	Text    string       `json:"text"`
	Marks   *InlineMarks `json:"marks,omitempty"`
	Mention *Mention     `json:"mention,omitempty"`
}

// Clone deep-copies an InlineRun.
func (r InlineRun) Clone() InlineRun {
	return InlineRun{
		Text:    r.Text,
		Marks:   r.Marks.Clone(),
		Mention: r.Mention.Clone(),
	}
}

// InlineContent is a slice of inline runs.
type InlineContent []InlineRun

// StoredEmbed wraps a Mention inside a stored rich-text run.
type StoredEmbed struct {
	Mention *Mention `json:"mention"`
}

// StoredRun mirrors src/core/stored-runs.ts StoredRun.
type StoredRun struct {
	Text  string       `json:"text,omitempty"`
	Embed *StoredEmbed `json:"embed,omitempty"`
	Marks *InlineMarks `json:"marks,omitempty"`
}

// MentionView mirrors src/core/inline-content.ts MentionView.
type MentionView struct {
	Label    string      `json:"label"`
	Icon     string      `json:"icon,omitempty"`
	IconFile *StoredFile `json:"iconFile,omitempty"`
	Glyph    string      `json:"glyph,omitempty"`
	State    string      `json:"state,omitempty"`
}

// DescribeMention resolves a Mention to its readable label and metadata.
type DescribeMention func(mention *Mention) MentionView

// TableColumn mirrors SimpleTable["columns"][number].
type TableColumn struct {
	ID    string `json:"id"`
	Width *int   `json:"width,omitempty"`
}

// TableRow mirrors src/core/types.ts TableRow.
type TableRow struct {
	Order float64                  `json:"order"`
	Cells map[string]InlineContent `json:"cells"`
}

// GridRow is an ordered row with its ID.
type GridRow struct {
	ID    string                   `json:"id"`
	Order float64                  `json:"order"`
	Cells map[string]InlineContent `json:"cells"`
}

// TableSpan represents a merged cell region.
type TableSpan struct {
	Row     string `json:"row"`
	Column  string `json:"column"`
	Rows    int    `json:"rows"`
	Columns int    `json:"columns"`
}

// CellAlign holds optional horizontal and vertical alignment.
type CellAlign struct {
	H string `json:"h,omitempty"`
	V string `json:"v,omitempty"`
}

// CellRect is a 0-based index rectangle of cells.
type CellRect struct {
	Row     int `json:"row"`
	Column  int `json:"column"`
	Rows    int `json:"rows"`
	Columns int `json:"columns"`
}

// SimpleTable mirrors src/core/types.ts SimpleTable.
type SimpleTable struct {
	Columns      []TableColumn        `json:"columns"`
	Rows         map[string]TableRow  `json:"rows"`
	HeaderRow    bool                 `json:"header_row,omitempty"`
	HeaderColumn bool                 `json:"header_column,omitempty"`
	Spans        []TableSpan          `json:"spans,omitempty"`
	Aligns       map[string]CellAlign `json:"aligns,omitempty"`
	Colors       map[string]string    `json:"colors,omitempty"`
}

// TableGrid is the normalized, ordered view of a SimpleTable.
type TableGrid struct {
	Columns      []TableColumn        `json:"columns"`
	Rows         []GridRow            `json:"rows"`
	HeaderRow    bool                 `json:"header_row"`
	HeaderColumn bool                 `json:"header_column"`
	Spans        []TableSpan          `json:"spans"`
	Aligns       map[string]CellAlign `json:"aligns"`
	Colors       map[string]string    `json:"colors"`
}

// PostMedia mirrors src/core/types.ts PostMedia.
type PostMedia struct {
	Kind   string `json:"kind"`
	URL    string `json:"url"`
	Width  *int   `json:"width,omitempty"`
	Height *int   `json:"height,omitempty"`
}

// Embed mirrors VideoEmbed | PostEmbed from src/core/types.ts.
type Embed struct {
	Provider  string      `json:"provider"`
	URL       string      `json:"url"`
	VideoID   string      `json:"video_id,omitempty"`
	Start     *int        `json:"start,omitempty"`
	Vertical  bool        `json:"vertical,omitempty"`
	Title     string      `json:"title,omitempty"`
	Author    string      `json:"author,omitempty"`
	Handle    string      `json:"handle,omitempty"`
	PostID    string      `json:"post_id,omitempty"`
	Name      string      `json:"name,omitempty"`
	Text      string      `json:"text,omitempty"`
	Date      string      `json:"date,omitempty"`
	Posted    string      `json:"posted,omitempty"`
	Avatar    string      `json:"avatar,omitempty"`
	Media     []PostMedia `json:"media,omitempty"`
	Sensitive bool        `json:"sensitive,omitempty"`
	Read      bool        `json:"read,omitempty"`
}

// CanvasFrame mirrors schema.ts canvasFrame.
type CanvasFrame struct {
	X float64  `json:"x"`
	Y float64  `json:"y"`
	W float64  `json:"w"`
	H float64  `json:"h"`
	Z *float64 `json:"z,omitempty"`
}

// CanvasShape mirrors schema.ts canvasShape.
type CanvasShape struct {
	Kind string `json:"kind"`
}

// CanvasEdge mirrors schema.ts canvasEdge.
type CanvasEdge struct {
	From      string    `json:"from"`
	To        string    `json:"to"`
	FromSide  string    `json:"from_side,omitempty"`
	ToSide    string    `json:"to_side,omitempty"`
	FromPoint []float64 `json:"from_point,omitempty"`
	ToPoint   []float64 `json:"to_point,omitempty"`
	Arrow     string    `json:"arrow,omitempty"`
	Style     string    `json:"style,omitempty"`
}

// CanvasInkStroke mirrors schema.ts canvasInkStroke.
type CanvasInkStroke struct {
	ID      string      `json:"id"`
	Points  [][]float64 `json:"points"`
	Width   float64     `json:"width"`
	Color   string      `json:"color"`
	Opacity *float64    `json:"opacity,omitempty"`
}

// CanvasInk mirrors schema.ts canvasInk.
type CanvasInk struct {
	Strokes []CanvasInkStroke `json:"strokes"`
}

// CanvasExcerpt mirrors schema.ts canvasExcerpt.
type CanvasExcerpt struct {
	PageID      string `json:"page_id"`
	BlockID     string `json:"block_id,omitempty"`
	SourceTitle string `json:"source_title,omitempty"`
	Quote       string `json:"quote,omitempty"`
}

// CanvasProjection mirrors schema.ts canvasProjection.
type CanvasProjection struct {
	RootPageID   string            `json:"root_page_id"`
	OriginX      *float64          `json:"origin_x,omitempty"`
	OriginY      *float64          `json:"origin_y,omitempty"`
	CollapsedIDs []string          `json:"collapsed_ids,omitempty"`
	TimelineIDs  []string          `json:"timeline_ids,omitempty"`
	Annotations  map[string]string `json:"annotations,omitempty"`
}

// CanvasConfig mirrors PageRecord["canvas"].
type CanvasConfig struct {
	Background string            `json:"background,omitempty"`
	Locked     *bool             `json:"locked,omitempty"`
	Projection *CanvasProjection `json:"projection,omitempty"`
}

// SlidesConfig mirrors PageRecord["slides"].
type SlidesConfig struct {
	Theme           string `json:"theme,omitempty"`
	Ratio           string `json:"ratio,omitempty"`
	Transition      string `json:"transition,omitempty"`
	ShowPublicNotes *bool  `json:"show_public_notes,omitempty"`
}

// SlideMeta mirrors BlockRecord["slide"].
type SlideMeta struct {
	Layout     string  `json:"layout,omitempty"`
	Background string  `json:"background,omitempty"`
	Transition string  `json:"transition,omitempty"`
	Notes      *string `json:"notes,omitempty"`
}

// SourceFileMeta mirrors PageRecord["source_file"].
type SourceFileMeta struct {
	Name string `json:"name"`
	Kind string `json:"kind"`
}

// Block mirrors src/core/types.ts Block.
type Block struct {
	ID       string         `json:"id"`
	Kind     string         `json:"kind"`
	ParentID *string        `json:"parent_id"`
	Order    float64        `json:"order"`
	Content  InlineContent  `json:"content"`
	Checked  *bool          `json:"checked,omitempty"`
	Language *string        `json:"language,omitempty"`
	Color    string         `json:"color,omitempty"`
	Icon     string         `json:"icon,omitempty"`
	File     *StoredFile    `json:"file,omitempty"`
	Width    *int           `json:"width,omitempty"`
	Align    string         `json:"align,omitempty"`
	Name     string         `json:"name,omitempty"`
	Table    *SimpleTable   `json:"table,omitempty"`
	Embed    *Embed         `json:"embed,omitempty"`
	Frame    *CanvasFrame   `json:"frame,omitempty"`
	Shape    *CanvasShape   `json:"shape,omitempty"`
	Edge     *CanvasEdge    `json:"edge,omitempty"`
	Ink      *CanvasInk     `json:"ink,omitempty"`
	Excerpt  *CanvasExcerpt `json:"excerpt,omitempty"`
	Slide    *SlideMeta     `json:"slide,omitempty"`
}

// BlockTree mirrors src/core/types.ts BlockTree.
type BlockTree struct {
	ByID map[string]*Block `json:"by_id"`
}

// StatusOption mirrors DatabaseProperty["status_options"][number].
type StatusOption struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	Color string `json:"color"`
	Group string `json:"group"`
}

// DatabaseProperty mirrors src/core/types.ts DatabaseProperty.
type DatabaseProperty struct {
	ID                   string            `json:"id"`
	Name                 string            `json:"name"`
	Type                 string            `json:"type"`
	Options              []string          `json:"options,omitempty"`
	OptionColors         map[string]string `json:"option_colors,omitempty"`
	Icon                 string            `json:"icon,omitempty"`
	StatusOptions        []StatusOption    `json:"status_options,omitempty"`
	DefaultStatus        string            `json:"default_status,omitempty"`
	RelationDatabase     string            `json:"relation_database,omitempty"`
	RelationLimit        string            `json:"relation_limit,omitempty"`
	RelationTwoWay       *bool             `json:"relation_two_way,omitempty"`
	RelationBacklinkName string            `json:"relation_backlink_name,omitempty"`
	RelationOrigin       string            `json:"relation_origin,omitempty"`
	Formula              string            `json:"formula,omitempty"`
}

// ViewSort mirrors src/core/types.ts ViewSort.
type ViewSort struct {
	PropertyID string `json:"property_id"`
	Direction  string `json:"direction"`
}

// FilterCondition mirrors src/core/types.ts FilterCondition.
type FilterCondition struct {
	PropertyID string  `json:"property_id"`
	Op         string  `json:"op,omitempty"`
	Value      *string `json:"value,omitempty"`
}

// LegacyFilter mirrors DatabaseView["filter"].
type LegacyFilter struct {
	PropertyID string `json:"property_id"`
	Value      string `json:"value"`
}

// ViewFilter represents either a single FilterCondition or a FilterGroup ({logic, conditions}).
type ViewFilter struct {
	// Condition fields
	PropertyID string  `json:"property_id,omitempty"`
	Op         string  `json:"op,omitempty"`
	Value      *string `json:"value,omitempty"`
	// Group fields
	Logic      string            `json:"logic,omitempty"`
	Conditions []FilterCondition `json:"conditions,omitempty"`
}

// IsGroup reports whether this filter item is a logic group.
func (f ViewFilter) IsGroup() bool {
	return (f.Logic == "and" || f.Logic == "or") && f.Conditions != nil && f.PropertyID == ""
}

// IsCondition reports whether this filter item is a single condition.
func (f ViewFilter) IsCondition() bool {
	return f.PropertyID != ""
}

// AsCondition returns this item as a FilterCondition.
func (f ViewFilter) AsCondition() FilterCondition {
	return FilterCondition{
		PropertyID: f.PropertyID,
		Op:         f.Op,
		Value:      f.Value,
	}
}

// DatabaseView mirrors src/core/types.ts DatabaseView.
type DatabaseView struct {
	ID             string             `json:"id"`
	Name           string             `json:"name"`
	Kind           string             `json:"kind"`
	Filter         *LegacyFilter      `json:"filter,omitempty"`
	Filters        []ViewFilter       `json:"filters,omitempty"`
	Sorts          []ViewSort         `json:"sorts,omitempty"`
	GroupBy        string             `json:"group_by,omitempty"`
	Hidden         []string           `json:"hidden,omitempty"`
	Calcs          map[string]string  `json:"calcs,omitempty"`
	DateBy         string             `json:"date_by,omitempty"`
	Minimal        *bool              `json:"minimal,omitempty"`
	CardPreview    string             `json:"card_preview,omitempty"`
	CardProperties []string           `json:"card_properties,omitempty"`
	Widths         map[string]float64 `json:"widths,omitempty"`
	Wrap           map[string]any     `json:"wrap,omitempty"`
}

// DatabaseConfig mirrors src/core/types.ts DatabaseConfig.
type DatabaseConfig struct {
	Properties     []DatabaseProperty `json:"properties"`
	Views          []DatabaseView     `json:"views"`
	TitleName      string             `json:"title_name,omitempty"`
	TitleIcon      string             `json:"title_icon,omitempty"`
	SubItemsParent string             `json:"sub_items_parent,omitempty"`
}

// AppDatabaseAccess mirrors PageRecord["app"]["databases"][number].
type AppDatabaseAccess struct {
	ID    string `json:"id"`
	Read  bool   `json:"read"`
	Write bool   `json:"write"`
}

// AppConfig mirrors PageRecord["app"].
type AppConfig struct {
	Enabled   *string             `json:"enabled,omitempty"`
	Draft     *string             `json:"draft,omitempty"`
	Databases []AppDatabaseAccess `json:"databases,omitempty"`
}

// NotePage mirrors src/core/types.ts NotePage.
type NotePage struct {
	ID            string                  `json:"id"`
	Title         string                  `json:"title"`
	TitleContent  InlineContent           `json:"title_content,omitempty"`
	Icon          string                  `json:"icon"`
	Kind          string                  `json:"kind"`
	Pinned        *bool                   `json:"pinned,omitempty"`
	Tags          []string                `json:"tags,omitempty"`
	CompletedAt   string                  `json:"completed_at,omitempty"`
	LinkedPageIDs []string                `json:"linked_page_ids,omitempty"`
	TodoOrder     *float64                `json:"todo_order,omitempty"`
	Color         string                  `json:"color,omitempty"`
	ParentID      *string                 `json:"parent_id"`
	BlockTree     *BlockTree              `json:"block_tree,omitempty"`
	Properties    map[string]string       `json:"properties,omitempty"`
	PropertyFiles map[string][]StoredFile `json:"property_files,omitempty"`
	Database      *DatabaseConfig         `json:"database,omitempty"`
	App           *AppConfig              `json:"app,omitempty"`
	Canvas        *CanvasConfig           `json:"canvas,omitempty"`
	Slides        *SlidesConfig           `json:"slides,omitempty"`
	CreatedAt     string                  `json:"created_at"`
	UpdatedAt     string                  `json:"updated_at"`
	CreatedBy     string                  `json:"created_by"`
	UpdatedBy     string                  `json:"updated_by"`
	Archived      *bool                   `json:"archived,omitempty"`
	ArchivedAt    string                  `json:"archived_at,omitempty"`
	Shelved       *bool                   `json:"shelved,omitempty"`
	ShelvedAt     string                  `json:"shelved_at,omitempty"`
	Purging       *bool                   `json:"purging,omitempty"`
	RowOrder      *float64                `json:"row_order,omitempty"`
	SidebarOrder  *float64                `json:"sidebar_order,omitempty"`
	ShareSpaceID  string                  `json:"share_space_id,omitempty"`
	Cover         string                  `json:"cover,omitempty"`
	CoverImage    *StoredFile             `json:"cover_image,omitempty"`
	IconImage     *StoredFile             `json:"icon_image,omitempty"`
	FullWidth     *bool                   `json:"full_width,omitempty"`
	Font          string                  `json:"font,omitempty"`
	SourceFile    *SourceFileMeta         `json:"source_file,omitempty"`
	ExtraFields   map[string]any          `json:"-"`
}

// PageVersion mirrors src/core/types.ts PageVersion.
type PageVersion struct {
	ID              string   `json:"id"`
	PageID          string   `json:"page_id"`
	AuthorID        string   `json:"author_id"`
	AuthorName      string   `json:"author_name"`
	AuthorAvatarURL *string  `json:"author_avatar_url,omitempty"`
	Summary         string   `json:"summary"`
	CreatedAt       string   `json:"created_at"`
	Snapshot        NotePage `json:"snapshot"`
	Restored        bool     `json:"restored,omitempty"`
	Pinned          bool     `json:"pinned,omitempty"`
}

// HistoryPart mirrors schema.ts versions record.
type HistoryPart struct {
	Page       string `json:"page"`
	Version    string `json:"version"`
	Generation string `json:"generation"`
	CreatedAt  string `json:"created_at"`
	Part       int    `json:"part"`
	Parts      int    `json:"parts"`
	Payload    string `json:"payload"`
	Pinned     bool   `json:"pinned,omitempty"`
}

// PageEvent mirrors src/core/types.ts PageEvent.
type PageEvent struct {
	ID              string   `json:"id"`
	PageID          string   `json:"page_id"`
	AuthorID        string   `json:"author_id"`
	AuthorName      string   `json:"author_name"`
	AuthorAvatarURL *string  `json:"author_avatar_url"`
	Label           string   `json:"label"`
	Targets         []string `json:"targets"`
	Merged          int      `json:"merged"`
	CreatedAt       string   `json:"created_at"`
}

// GraphGroup mirrors schema.ts graph.groups[number].
type GraphGroup struct {
	Query string `json:"query"`
	Color string `json:"color"`
}

// GraphOpenSections mirrors schema.ts graph.open.
type GraphOpenSections struct {
	Filters bool `json:"filters"`
	Groups  bool `json:"groups"`
	Display bool `json:"display"`
	Forces  bool `json:"forces"`
}

// GraphSettings mirrors src/core/types.ts GraphSettings.
type GraphSettings struct {
	Search        string            `json:"search"`
	Rows          bool              `json:"rows"`
	Orphans       bool              `json:"orphans"`
	Depth         float64           `json:"depth"`
	Groups        []GraphGroup      `json:"groups"`
	Arrows        bool              `json:"arrows"`
	TextFade      float64           `json:"text_fade"`
	NodeSize      float64           `json:"node_size"`
	LinkThickness float64           `json:"link_thickness"`
	CenterForce   float64           `json:"center_force"`
	RepelForce    float64           `json:"repel_force"`
	LinkForce     float64           `json:"link_force"`
	LinkDistance  float64           `json:"link_distance"`
	Open          GraphOpenSections `json:"open"`
}

// WorkspacePreferences mirrors src/core/types.ts WorkspacePreferences.
type WorkspacePreferences struct {
	Theme            string            `json:"theme"`
	DefaultFullWidth bool              `json:"default_full_width"`
	SidebarWidth     float64           `json:"sidebar_width"`
	SidebarCollapsed bool              `json:"sidebar_collapsed"`
	DatabaseViews    map[string]string `json:"database_views"`
	Favorites        []string          `json:"favorites"`
	SidebarView      string            `json:"sidebar_view"`
	SidebarSort      string            `json:"sidebar_sort"`
	Graph            GraphSettings     `json:"graph"`
	PinnedMemoTags   []string          `json:"pinned_memo_tags"`
	TodoColorLabels  map[string]string `json:"todo_color_labels"`
}

// WorkspaceState mirrors src/core/types.ts WorkspaceState.
type WorkspaceState struct {
	Pages       map[string]*NotePage               `json:"pages"`
	Roots       []string                           `json:"roots"`
	Versions    map[string]map[string]*PageVersion `json:"versions"`
	PageEvents  map[string]map[string]*PageEvent   `json:"pageEvents"`
	Preferences WorkspacePreferences               `json:"preferences"`
}

// PermissionSpace is the minimal space view needed by page-tree permission checks.
type PermissionSpace struct {
	Role          string
	KnowledgeBase *PermissionKB
}

// PermissionKB holds knowledge-base flags checked by page-tree permission helpers.
type PermissionKB struct {
	HomePageID string
	Archived   bool
}

// MarshalJSONNoEscape encodes v with SetEscapeHTML(false) and trims trailing newline.
func MarshalJSONNoEscape(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	b := buf.Bytes()
	if len(b) > 0 && b[len(b)-1] == '\n' {
		b = b[:len(b)-1]
	}
	return b, nil
}

// JSONBytes returns UTF-8 byte length of v serialized as JSON.
func JSONBytes(v any) int {
	b, err := MarshalJSONNoEscape(v)
	if err != nil {
		return 0
	}
	return len(b)
}

// jsRound matches JavaScript Math.round (half towards +infinity).
func jsRound(x float64) float64 {
	return math.Floor(x + 0.5)
}

func jsRoundInt(x float64) int {
	return int(jsRound(x))
}

func boolVal(p *bool) bool {
	return p != nil && *p
}

func strPtr(s string) *string {
	return &s
}

func boolPtr(b bool) *bool {
	return &b
}

func intPtr(n int) *int {
	return &n
}

func floatPtr(f float64) *float64 {
	return &f
}

func asFiniteFloat(v any) (float64, bool) {
	switch n := v.(type) {
	case float64:
		if math.IsNaN(n) || math.IsInf(n, 0) {
			return 0, false
		}
		return n, true
	case int:
		return float64(n), true
	case int64:
		return float64(n), true
	case json.Number:
		f, err := n.Float64()
		if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
			return 0, false
		}
		return f, true
	default:
		return 0, false
	}
}
