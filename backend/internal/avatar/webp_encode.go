package avatar

import (
	"encoding/binary"
	"fmt"
	"image"
	"math/bits"
	"sort"
)

var vp8lCodeLengthOrder = [19]int{
	17, 18, 0, 1, 2, 3, 4, 5, 16, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
}

type lsbBitWriter struct {
	buf   []byte
	acc   uint64
	nbits uint
}

func (w *lsbBitWriter) writeBits(val uint32, n uint) {
	w.acc |= uint64(val) << w.nbits
	w.nbits += n
	for w.nbits >= 8 {
		w.buf = append(w.buf, byte(w.acc))
		w.acc >>= 8
		w.nbits -= 8
	}
}

func (w *lsbBitWriter) flush() []byte {
	if w.nbits > 0 {
		w.buf = append(w.buf, byte(w.acc))
		w.acc = 0
		w.nbits = 0
	}
	return w.buf
}

type huffTable struct {
	lengths []int
	codes   []uint16 // bit-reversed canonical codes ready for LSB-first writeBits
}

type pkgNode struct {
	weight int64
	sym    int // >= 0 for leaf, -1 for internal pair
	left   *pkgNode
	right  *pkgNode
}

// packageMerge computes optimal length-limited Huffman code lengths (1..maxBits)
// for the given symbol frequencies, guaranteeing exact Kraft sum == 2^maxBits.
func packageMerge(freqs []int, maxBits int) []int {
	type symFreq struct {
		sym  int
		freq int64
	}
	var active []symFreq
	for s, f := range freqs {
		if f > 0 {
			active = append(active, symFreq{sym: s, freq: int64(f)})
		}
	}
	lens := make([]int, len(freqs))
	n := len(active)
	if n == 0 {
		return lens
	}
	if n == 1 {
		lens[active[0].sym] = 1
		return lens
	}
	if n == 2 {
		lens[active[0].sym] = 1
		lens[active[1].sym] = 1
		return lens
	}

	sort.Slice(active, func(i, j int) bool {
		if active[i].freq != active[j].freq {
			return active[i].freq < active[j].freq
		}
		return active[i].sym < active[j].sym
	})

	leaves := make([]*pkgNode, n)
	for i, sf := range active {
		leaves[i] = &pkgNode{weight: sf.freq, sym: sf.sym}
	}

	var prev []*pkgNode
	for level := 0; level < maxBits; level++ {
		pairs := make([]*pkgNode, 0, len(prev)/2)
		for i := 0; i+1 < len(prev); i += 2 {
			pairs = append(pairs, &pkgNode{
				weight: prev[i].weight + prev[i+1].weight,
				sym:    -1,
				left:   prev[i],
				right:  prev[i+1],
			})
		}
		// Merge sorted leaves and sorted pairs.
		merged := make([]*pkgNode, 0, len(leaves)+len(pairs))
		li, pi := 0, 0
		for li < len(leaves) && pi < len(pairs) {
			if leaves[li].weight <= pairs[pi].weight {
				merged = append(merged, leaves[li])
				li++
			} else {
				merged = append(merged, pairs[pi])
				pi++
			}
		}
		merged = append(merged, leaves[li:]...)
		merged = append(merged, pairs[pi:]...)
		prev = merged
	}

	var walk func(nd *pkgNode)
	walk = func(nd *pkgNode) {
		if nd.sym >= 0 {
			lens[nd.sym]++
			return
		}
		walk(nd.left)
		walk(nd.right)
	}
	limit := 2*n - 2
	if limit > len(prev) {
		limit = len(prev)
	}
	for i := 0; i < limit; i++ {
		walk(prev[i])
	}
	return lens
}

func buildCanonicalCodes(lengths []int, maxBits int) huffTable {
	blCount := make([]int, maxBits+1)
	for _, l := range lengths {
		if l > 0 {
			blCount[l]++
		}
	}
	nextCode := make([]uint16, maxBits+1)
	var code uint16
	for b := 1; b <= maxBits; b++ {
		code = (code + uint16(blCount[b-1])) << 1
		nextCode[b] = code
	}
	codes := make([]uint16, len(lengths))
	for sym, l := range lengths {
		if l > 0 {
			c := nextCode[l]
			nextCode[l]++
			codes[sym] = bits.Reverse16(c) >> (16 - uint(l))
		}
	}
	return huffTable{lengths: lengths, codes: codes}
}

func writePrefixCode(bw *lsbBitWriter, freqs []int, alphabetSize int) huffTable {
	var active []int
	for s := 0; s < alphabetSize && s < len(freqs); s++ {
		if freqs[s] > 0 {
			active = append(active, s)
		}
	}

	// Simple prefix code for 0, 1, or 2 distinct symbols (all literals are < 256).
	if len(active) <= 2 {
		bw.writeBits(1, 1) // simple code
		lens := make([]int, alphabetSize)
		codes := make([]uint16, alphabetSize)
		if len(active) <= 1 {
			sym0 := 0
			if len(active) == 1 {
				sym0 = active[0]
			}
			bw.writeBits(0, 1) // 1 symbol
			if sym0 <= 1 {
				bw.writeBits(0, 1) // 1-bit symbol
				bw.writeBits(uint32(sym0), 1)
			} else {
				bw.writeBits(1, 1) // 8-bit symbol
				bw.writeBits(uint32(sym0), 8)
			}
			// 0-bit encoding for single symbol.
			return huffTable{lengths: lens, codes: codes}
		}
		sym0, sym1 := active[0], active[1]
		bw.writeBits(1, 1) // 2 symbols
		if sym0 <= 1 {
			bw.writeBits(0, 1)
			bw.writeBits(uint32(sym0), 1)
		} else {
			bw.writeBits(1, 1)
			bw.writeBits(uint32(sym0), 8)
		}
		bw.writeBits(uint32(sym1), 8)
		lens[sym0], codes[sym0] = 1, 0
		lens[sym1], codes[sym1] = 1, 1
		return huffTable{lengths: lens, codes: codes}
	}

	// Normal prefix code (3+ active symbols, max bit length 15).
	bw.writeBits(0, 1)
	paddedFreqs := make([]int, alphabetSize)
	copy(paddedFreqs, freqs)
	symLens := packageMerge(paddedFreqs, 15)
	tbl := buildCanonicalCodes(symLens, 15)

	// Count frequencies of code-length values 0..15.
	clFreqs := make([]int, 19)
	distinctCL := 0
	onlyCL := 0
	for _, l := range symLens {
		if clFreqs[l] == 0 {
			distinctCL++
			onlyCL = l
		}
		clFreqs[l]++
	}
	// Guarantee at least 2 symbols in the code-length Huffman tree to avoid single-symbol edge cases.
	if distinctCL == 1 {
		dummy := 0
		if onlyCL == 0 {
			dummy = 1
		}
		clFreqs[dummy] = 1
	}

	clLens := packageMerge(clFreqs, 7)
	clTbl := buildCanonicalCodes(clLens, 7)

	numCL := 4
	for i := len(vp8lCodeLengthOrder) - 1; i >= 4; i-- {
		if clLens[vp8lCodeLengthOrder[i]] > 0 {
			numCL = i + 1
			break
		}
	}
	bw.writeBits(uint32(numCL-4), 4)
	for i := 0; i < numCL; i++ {
		bw.writeBits(uint32(clLens[vp8lCodeLengthOrder[i]]), 3)
	}
	bw.writeBits(0, 1) // use_length = 0 (encode full alphabetSize lengths)
	for _, l := range symLens {
		bw.writeBits(uint32(clTbl.codes[l]), uint(clTbl.lengths[l]))
	}
	return tbl
}

// EncodeWebPLossless encodes img as a standard RFC 9649 VP8L lossless WebP
// without any metadata chunks (EXIF, ICC, XMP).
func EncodeWebPLossless(img image.Image) ([]byte, error) {
	nrgba := toNRGBA(img)
	w, h := nrgba.Bounds().Dx(), nrgba.Bounds().Dy()
	if w <= 0 || h <= 0 || w > 16384 || h > 16384 {
		return nil, fmt.Errorf("webp dimensions out of range: %dx%d", w, h)
	}

	pixelCount := w * h
	// Step 1: SubtractGreen transform (R' = R-G, B' = B-G mod 256).
	sg := make([]byte, pixelCount*4)
	alphaUsed := uint32(0)
	for y := 0; y < h; y++ {
		srcRow := y * nrgba.Stride
		dstRow := y * w * 4
		for x := 0; x < w; x++ {
			so := srcRow + x*4
			do := dstRow + x*4
			r, g, b, a := nrgba.Pix[so], nrgba.Pix[so+1], nrgba.Pix[so+2], nrgba.Pix[so+3]
			if a != 255 {
				alphaUsed = 1
			}
			sg[do] = r - g
			sg[do+1] = g
			sg[do+2] = b - g
			sg[do+3] = a
		}
	}

	// Step 2: Predictor transform (RFC 9649 §3.1, mode 7 = avg(L, T)) on SubtractGreen image.
	// Decoder applies transforms in reverse header order: inv(Predictor) -> inv(SubtractGreen).
	gBuf := make([]byte, pixelCount)
	rBuf := make([]byte, pixelCount)
	bBuf := make([]byte, pixelCount)
	aBuf := make([]byte, pixelCount)
	var gFreq [280]int
	var rFreq, bFreq, aFreq [256]int

	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			idx := y*w + x
			off := idx * 4
			var pr, pg, pb, pa byte
			switch {
			case x == 0 && y == 0:
				pa = 255 // ARGB 0xff000000
			case y == 0:
				lo := off - 4
				pr, pg, pb, pa = sg[lo], sg[lo+1], sg[lo+2], sg[lo+3]
			case x == 0:
				to := off - w*4
				pr, pg, pb, pa = sg[to], sg[to+1], sg[to+2], sg[to+3]
			default:
				lo := off - 4
				to := off - w*4
				pr = byte((int(sg[lo]) + int(sg[to])) >> 1)
				pg = byte((int(sg[lo+1]) + int(sg[to+1])) >> 1)
				pb = byte((int(sg[lo+2]) + int(sg[to+2])) >> 1)
				pa = byte((int(sg[lo+3]) + int(sg[to+3])) >> 1)
			}
			rr := sg[off] - pr
			rg := sg[off+1] - pg
			rb := sg[off+2] - pb
			ra := sg[off+3] - pa
			gBuf[idx] = rg
			rBuf[idx] = rr
			bBuf[idx] = rb
			aBuf[idx] = ra
			gFreq[rg]++
			rFreq[rr]++
			bFreq[rb]++
			aFreq[ra]++
		}
	}

	bw := lsbBitWriter{buf: make([]byte, 0, pixelCount+1024)}
	bw.writeBits(0x2f, 8) // VP8L signature
	bw.writeBits(uint32(w-1), 14)
	bw.writeBits(uint32(h-1), 14)
	bw.writeBits(alphaUsed, 1)
	bw.writeBits(0, 3) // version = 0

	// Transform 0: SubtractGreen (type 2).
	bw.writeBits(1, 1)
	bw.writeBits(2, 2)

	// Transform 1: Predictor (type 0), block size 2^9 = 512, constant mode 7 (avg(L, T)).
	bw.writeBits(1, 1)
	bw.writeBits(0, 2)
	bw.writeBits(7, 3) // size_bits = 7 + 2 = 9 (512x512 blocks)
	// Sub-image has no meta-Huffman bit; single-symbol codes emit 0 bits per sub-pixel.
	bw.writeBits(0, 1) // no color cache
	var modeFreq [280]int
	modeFreq[7] = 1
	var zeroFreq [256]int
	zeroFreq[0] = 1
	var opaqueFreq [256]int
	opaqueFreq[255] = 1
	_ = writePrefixCode(&bw, modeFreq[:], 280)   // G = mode 7
	_ = writePrefixCode(&bw, zeroFreq[:], 256)   // R = 0
	_ = writePrefixCode(&bw, zeroFreq[:], 256)   // B = 0
	_ = writePrefixCode(&bw, opaqueFreq[:], 256) // A = 255
	_ = writePrefixCode(&bw, nil, 40)            // unused distance

	// End of transforms.
	bw.writeBits(0, 1)

	bw.writeBits(0, 1) // no color cache
	bw.writeBits(0, 1) // single meta-Huffman group

	gTbl := writePrefixCode(&bw, gFreq[:], 280)
	rTbl := writePrefixCode(&bw, rFreq[:], 256)
	bTbl := writePrefixCode(&bw, bFreq[:], 256)
	aTbl := writePrefixCode(&bw, aFreq[:], 256)
	_ = writePrefixCode(&bw, nil, 40) // unused backward-distance table

	for i := 0; i < pixelCount; i++ {
		if l := gTbl.lengths[gBuf[i]]; l > 0 {
			bw.writeBits(uint32(gTbl.codes[gBuf[i]]), uint(l))
		}
		if l := rTbl.lengths[rBuf[i]]; l > 0 {
			bw.writeBits(uint32(rTbl.codes[rBuf[i]]), uint(l))
		}
		if l := bTbl.lengths[bBuf[i]]; l > 0 {
			bw.writeBits(uint32(bTbl.codes[bBuf[i]]), uint(l))
		}
		if l := aTbl.lengths[aBuf[i]]; l > 0 {
			bw.writeBits(uint32(aTbl.codes[aBuf[i]]), uint(l))
		}
	}
	payload := bw.flush()

	pad := len(payload) & 1
	riffSize := uint32(4 + 8 + len(payload) + pad)
	out := make([]byte, 20+len(payload)+pad)
	copy(out[0:4], "RIFF")
	binary.LittleEndian.PutUint32(out[4:8], riffSize)
	copy(out[8:12], "WEBP")
	copy(out[12:16], "VP8L")
	binary.LittleEndian.PutUint32(out[16:20], uint32(len(payload)))
	copy(out[20:], payload)
	return out, nil
}
