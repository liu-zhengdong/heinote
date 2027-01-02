package ot

import (
	"encoding/json"
	"os"
	"reflect"
	"strings"
	"testing"
)

type vector struct {
	Name, Kind, Field string
	Base, Target      RichText
	Ops, Left, Right  []TextStep
	Page              Record
	Blocks            []RecordRow
	History, Incoming []PageOp
	Selection         *SelectionRange
	Replay, Undo      bool
	Want              any
}

func TestGolden(t *testing.T) {
	t.Parallel()
	raw, err := os.ReadFile("../../../tests/fixtures/ot-golden.json")
	if err != nil {
		t.Fatal(err)
	}
	var vectors []vector
	if err = json.Unmarshal(raw, &vectors); err != nil {
		t.Fatal(err)
	}
	if len(vectors) == 0 {
		t.Fatal("empty OT fixture")
	}
	for _, v := range vectors {
		t.Run(v.Kind+"/"+v.Name, func(t *testing.T) {
			input, _ := json.Marshal(v)
			got := evaluate(t, v)
			unchanged, _ := json.Marshal(v)
			if string(input) != string(unchanged) {
				t.Fatal("mutated input records or operations")
			}
			data, err := json.Marshal(got)
			if err != nil {
				t.Fatal(err)
			}
			var wire any
			if err = json.Unmarshal(data, &wire); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(wire, v.Want) {
				want, _ := json.Marshal(v.Want)
				t.Fatalf("got  %s\nwant %s", data, want)
			}
		})
	}
}

func evaluate(t *testing.T, v vector) any {
	apply := func(base RichText, ops []TextStep) RichText {
		t.Helper()
		result, err := ApplyTextOps(base, ops)
		if err != nil {
			t.Fatal(err)
		}
		return result
	}
	switch v.Kind {
	case "field":
		f := ParseFieldKey(v.Field)
		if f != nil {
			var key string
			switch f.Kind {
			case "block":
				key = BlockFieldKey(f.PageID, f.BlockID)
			case "title":
				key = TitleFieldKey(f.PageID)
			case "cell":
				key = CellFieldKey(f.PageID, f.BlockID, f.RowID, f.ColumnID)
			}
			if !reflect.DeepEqual(ParseFieldKey(key), f) {
				t.Fatalf("field address did not round-trip through %q", key)
			}
		}
		return f
	case "text":
		if err := ValidateTextOps(v.Base, v.Ops); err != nil {
			return err.Error()
		}
		after := apply(v.Base, v.Ops)
		inverse := InvertTextOps(v.Base, v.Ops)
		if !reflect.DeepEqual(apply(after, inverse), NormalizeRichText(v.Base)) {
			t.Fatal("inverse failed")
		}
		return Record{"length": RichTextLength(v.Base), "plain": RichTextPlain(v.Base), "after": after, "inverse": inverse}
	case "diff":
		ops := DiffRichText(v.Base, v.Target)
		if !reflect.DeepEqual(apply(v.Base, ops), NormalizeRichText(v.Target)) {
			t.Fatal("diff failed to reconstruct target")
		}
		return ops
	case "compose":
		ops := ComposeTextOps(v.Left, v.Right)
		after := apply(v.Base, ops)
		if !reflect.DeepEqual(after, apply(apply(v.Base, v.Left), v.Right)) {
			t.Fatal("composition differs from sequential edits")
		}
		return Record{"ops": ops, "after": after}
	case "pair":
		left, right := TransformTextPair(v.Left, v.Right)
		after := apply(apply(v.Base, v.Left), right)
		if !reflect.DeepEqual(after, apply(apply(v.Base, v.Right), left)) {
			t.Fatal("concurrent edits diverged")
		}
		return Record{"left": left, "right": right, "after": after}
	case "page":
		return evaluatePage(t, v)
	default:
		t.Fatalf("unknown vector kind %q", v.Kind)
	}
	return nil
}

func evaluatePage(t *testing.T, v vector) Record {
	base := PageStateFromRecords(str(v.Page["id"]), v.Page, v.Blocks)
	state := ClonePageState(base)
	mode := Materialize
	if v.Replay {
		mode = Replay
	}
	committed := []PageOp{}
	for _, op := range v.History {
		if err := ValidatePageOp(op); err != nil {
			t.Fatalf("invalid history %v: %v", op, err)
		}
		if applied := ApplyPageOp(state, op, mode).Applied; applied != nil {
			committed = append(committed, applied)
		}
	}
	for _, op := range v.Incoming {
		if err := ValidatePageOp(op); err != nil {
			t.Fatalf("invalid submission %v: %v", op, err)
		}
	}
	transformed := TransformPageOps(v.Incoming, committed)
	inverses := [][]PageOp{}
	results := []ApplyResult{}
	for _, op := range transformed {
		var prev *PageState
		if v.Undo {
			prev = ClonePageState(state)
		}
		result := ApplyPageOp(state, op, Materialize)
		if prev != nil && result.Applied != nil {
			inverses = append(inverses, InvertPageOp(prev, result.Applied))
		}
		results = append(results, result)
	}
	if err := AssertValidBlockTree(state); err != nil {
		t.Fatal(err)
	}
	records := RecordsFromPageState(state)
	log := committed
	for _, result := range results {
		if result.Applied != nil {
			log = append(log, result.Applied)
		}
	}
	// Exercise the same array and number representations as the stored log.
	data, err := json.Marshal(log)
	if err != nil {
		t.Fatal(err)
	}
	var stored []PageOp
	if err := json.Unmarshal(data, &stored); err != nil {
		t.Fatal(err)
	}
	replay := ClonePageState(base)
	for _, op := range stored {
		ApplyPageOp(replay, op, Replay)
	}
	if !reflect.DeepEqual(RecordsFromPageState(replay), records) {
		t.Fatal("replay diverged")
	}
	rebased := RebaseClientState(base, committed, v.Incoming, nil)
	if !reflect.DeepEqual(RecordsFromPageState(rebased.OptimisticState), records) {
		t.Fatal("optimistic state diverged")
	}
	out := Record{"committed": committed, "transformed": transformed, "results": results, "records": records}
	if v.Selection != nil {
		out["selection"] = TransformSelection(*v.Selection, committed)
	}
	if v.Undo {
		out["inverses"] = inverses
	}
	return out
}

func TestPageOpSchema(t *testing.T) {
	t.Parallel()
	for _, bad := range []PageOp{
		nil, {"type": "unknown"}, {"type": "delete_blocks", "blockIds": []string{}},
		{"type": "move_blocks", "blockIds": []string{"x"}},
		{"type": "move_blocks", "blockIds": []string{"x"}, "parentId": nil, "extra": true},
		{"type": "create_block", "block": Record{}, "afterId?": "x"},
		{"type": "set_block_fields", "blockId": strings.Repeat("😀", 129), "patch": Record{}},
		{"type": "text", "field": "x", "ops": []any{nil}},
		textOp("x", []TextStep{{"retain": 1.5}}),
		textOp("x", []TextStep{{"insert": "x", "delete": 1}}),
		textOp("x", []TextStep{{"delete": 10_000_001}}),
		textOp("x", []TextStep{{"insert": Record{"embed": nil}}}),
		textOp("x", []TextStep{{"delete": 0, "marks": Record{}}}),
	} {
		if ValidatePageOp(bad) == nil {
			t.Errorf("accepted malformed op: %v", bad)
		}
	}
	if err := ValidatePageOp(PageOp{"type": "set_block_fields", "blockId": strings.Repeat("😀", 128), "patch": Record{}}); err != nil {
		t.Fatal(err)
	}
}
