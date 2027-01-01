package ot

import "testing"

func benchmarkRichTextSample() (RichText, []TextStep, []TextStep) {
	base := RichText{
		{"text": "HeiNote collaborative editing kernel benchmark text with rich marks and emoji 🚀."},
	}
	left := DiffRichText(base, RichText{
		{"text": "HeiNote [Alpha] collaborative editing kernel benchmark text with rich marks and emoji 🚀."},
	})
	right := DiffRichText(base, RichText{
		{"text": "HeiNote collaborative editing kernel benchmark text with rich marks [Beta] and emoji 🚀."},
	})
	return base, left, right
}

func BenchmarkOTTransformBatch100(b *testing.B) {
	base, editA, editB := benchmarkRichTextSample()
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		for j := 0; j < 100; j++ {
			aPrime, bPrime := TransformTextPair(editA, editB)
			leftDoc, err := ApplyTextOps(base, editA)
			if err != nil {
				b.Fatal(err)
			}
			appliedA, err := ApplyTextOps(leftDoc, bPrime)
			if err != nil {
				b.Fatal(err)
			}
			rightDoc, err := ApplyTextOps(base, editB)
			if err != nil {
				b.Fatal(err)
			}
			appliedB, err := ApplyTextOps(rightDoc, aPrime)
			if err != nil {
				b.Fatal(err)
			}
			if len(appliedA) != len(appliedB) {
				b.Fatalf("OT convergence mismatch: %d != %d", len(appliedA), len(appliedB))
			}
		}
	}
}

func BenchmarkOTDiffRichText(b *testing.B) {
	before := RichText{
		{"text": "HeiNote collaborative editing kernel benchmark text with rich marks and emoji 🚀."},
	}
	after := RichText{
		{"text": "HeiNote [Alpha] collaborative editing kernel benchmark text with "},
		{"text": "rich marks [Beta]", "marks": Record{"bold": true}},
		{"text": " and emoji 🚀."},
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		steps := DiffRichText(before, after)
		if len(steps) == 0 {
			b.Fatal("expected non-empty diff")
		}
	}
}
