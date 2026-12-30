package ioops

// Subset of tools/onenote-wasm's JSON format used by the document and canvas
// projections. Optional coordinates and IDs distinguish zero from missing.
type oneSection struct {
	Name     string `json:"display_name"`
	Warnings []string
	Pages    []onePage
}

type onePage struct {
	ID, Title string
	Level     int
	Lines     []string `json:"recognized_lines"`
	Contents  []oneContent
}

type oneItem struct {
	Kind            string
	Items, Children []oneItem
	Contents        []oneContent
	Lists           []struct {
		Format  string `json:"list_format"`
		Restart *int   `json:"list_restart"`
	}
}

type oneContent struct {
	Kind, Text, Alignment string
	Items                 []oneItem
	Runs                  []oneRun
	Tags                  []struct {
		Shape     string
		Completed bool
		Task      bool `json:"task_tag"`
	} `json:"note_tags"`
	Style     string    `json:"style_id"`
	FontSize  int       `json:"font_size"`
	ColWidths []float64 `json:"col_widths"`
	Cells     [][]struct {
		BG       string `json:"background_color"`
		Elements []oneItem
	} `json:"contents"`
	Width, Height float64
	MaxWidth      *float64 `json:"layout_max_width"`
	ReservedWidth *float64 `json:"layout_reserved_width"`
	Background    bool     `json:"is_background"`
	Blob          *uint32  `json:"blob_id"`
	Preview       *uint32  `json:"preview_blob_id"`
	Inks          []oneInk `json:"embedded_inks"`
	oneInk
}

type oneInk struct {
	X       *float64 `json:"offset_horizontal"`
	Y       *float64 `json:"offset_vertical"`
	Strokes []oneStroke
}

type oneStroke struct {
	Color        *uint32
	Width        float64
	Transparency *uint8
	Points       [][2]float64
}

type oneRun struct {
	Text, Link, Color, Highlight                       string
	Bold, Italic, Underline, Strikethrough, Code, Math bool
	FontSize                                           int `json:"font_size"`
}
