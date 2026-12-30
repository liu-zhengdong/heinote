package ioops

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"

	"github.com/tetratelabs/wazero"
	"github.com/tetratelabs/wazero/api"
)

// Built by tools/onenote-wasm. Only env's positional reads and output streams
// are linked. The parser has no WASI, filesystem or network access.
//
//go:embed onenote-parser.wasm
var oneParser []byte

type oneHost struct {
	runtime wazero.Runtime
	module  wazero.CompiledModule
	src     *os.File
	size    int64
	output  *oneOutput
}

type oneResult struct {
	OK        bool
	Error     string
	Encrypted bool
	Warnings  []string
	Entries   []string
	Section   *oneSection
}

// The parser emits one CAB entry or embedded blob at a time. Use private
// temporary names. Archive names are metadata, never host filesystem paths.
type oneOutput struct {
	dir      string
	files    []oneFile
	active   *os.File
	limit    int64
	total    int64
	warnings []string
	err      error
}

type oneFile struct {
	id, kind        uint32
	name, ext, path string
	size            int64
}

func (o *oneOutput) begin(f oneFile, declared float64, isBlob bool) int32 {
	if o.err != nil || o.active != nil {
		return -1
	}
	if declared > float64(o.limit) && isBlob {
		o.warnings = append(o.warnings, fmt.Sprintf("附件 %s 超过 %d MiB 上限，已跳过。", f.name, o.limit>>20))
		return 1
	}
	if declared < 0 || declared > float64(o.limit) || (!isBlob && len(o.files) >= 2000) {
		o.err = errors.New("OneNote 归档超出文件大小或数量上限。")
		return -1
	}
	o.active, o.err = os.CreateTemp(o.dir, "entry-")
	if o.err != nil {
		return -1
	}
	f.path = o.active.Name()
	o.files = append(o.files, f)
	return 0
}

func (o *oneOutput) chunk(id uint32, data []byte) int32 {
	if o.err != nil || o.active == nil {
		return -1
	}
	f := &o.files[len(o.files)-1]
	f.size += int64(len(data))
	o.total += int64(len(data))
	if f.id != id || f.size > o.limit || o.total > 2<<30 {
		o.err = errors.New("OneNote 归档内容无效或解压超出上限。")
		return -1
	}
	_, o.err = o.active.Write(data)
	if o.err != nil {
		return -1
	}
	return 0
}

func (o *oneOutput) end(id uint32) int32 {
	if o.active == nil || o.files[len(o.files)-1].id != id {
		return -1
	}
	err := o.active.Close()
	o.active = nil
	if o.err == nil {
		o.err = err
	}
	if o.err != nil {
		return -1
	}
	return 0
}

func oneView(m api.Module, ptr, n uint32) []byte {
	data, ok := m.Memory().Read(ptr, n)
	if !ok {
		// wazero turns a host trap into a call error.
		panic("invalid OneNote memory range")
	}
	return data
}

// Compile once per import. Give each section fresh linear memory so even a
// malformed section cannot affect the next one.
func newOneHost(ctx context.Context) (*oneHost, error) {
	cfg := wazero.NewRuntimeConfig().WithMemoryLimitPages(8192).WithCloseOnContextDone(true)
	h := &oneHost{runtime: wazero.NewRuntimeWithConfig(ctx, cfg)}
	env := h.runtime.NewHostModuleBuilder("env")
	expose := func(name string, fn any) { env.NewFunctionBuilder().WithFunc(fn).Export("host_" + name) }
	expose("file_len", func() float64 { return float64(h.size) })
	expose("read_at", func(_ context.Context, m api.Module, lo, hi, ptr, n uint32) int32 {
		count, err := h.src.ReadAt(oneView(m, ptr, n), int64(hi)<<32|int64(lo))
		if err != nil && err != io.EOF {
			return -1
		}
		return int32(count)
	})
	expose("entry_begin", func(_ context.Context, m api.Module, id, p, n uint32, size float64) int32 {
		return h.output.begin(oneFile{id: id, name: string(oneView(m, p, n))}, size, false)
	})
	expose("blob_begin", func(_ context.Context, m api.Module, id, kind, p, n, x, k uint32, size float64) int32 {
		return h.output.begin(oneFile{id: id, kind: kind, name: string(oneView(m, p, n)), ext: string(oneView(m, x, k))}, size, true)
	})
	for _, prefix := range []string{"entry_", "blob_"} {
		expose(prefix+"chunk", func(_ context.Context, m api.Module, id, p, n uint32) int32 {
			return h.output.chunk(id, oneView(m, p, n))
		})
		expose(prefix+"end", func(id uint32) int32 { return h.output.end(id) })
	}
	_, err := env.Instantiate(ctx)
	if err == nil {
		h.module, err = h.runtime.CompileModule(ctx, oneParser)
	}
	if err != nil {
		h.runtime.Close(ctx)
		return nil, err
	}
	return h, nil
}

func (h *oneHost) run(ctx context.Context, src, method, hint string, out *oneOutput) (oneResult, error) {
	var r oneResult
	fd, err := os.Open(src)
	if err != nil {
		return r, err
	}
	defer fd.Close()
	info, err := fd.Stat()
	if err != nil {
		return r, err
	}
	h.src, h.size, h.output = fd, info.Size(), out
	defer func() {
		if out.active != nil {
			out.active.Close()
		}
		h.src, h.output = nil, nil
	}()
	mod, err := h.runtime.InstantiateModule(ctx, h.module, wazero.NewModuleConfig().WithName(""))
	if err != nil {
		return r, err
	}
	defer mod.Close(ctx)
	call := func(fn string, args ...uint64) (uint32, error) {
		results, err := mod.ExportedFunction(fn).Call(ctx, args...)
		if err != nil {
			return 0, fmt.Errorf("OneNote 解析器 %s 执行失败。", fn)
		}
		return uint32(results[0]), nil
	}
	var args []uint64
	if method == "parse_section" {
		ptr, err := call("alloc", uint64(len(hint)))
		if err != nil {
			return r, err
		}
		if ptr == 0 || !mod.Memory().WriteString(ptr, hint) {
			return r, errors.New("OneNote 解析器内存不足。")
		}
		args = []uint64{uint64(ptr), uint64(len(hint))}
	}
	_, err = call(method, args...)
	if ctx.Err() != nil {
		return r, ctx.Err()
	}
	if out.err != nil {
		return r, out.err
	}
	if err != nil {
		return r, err
	}
	ptr, err := call("last_result_ptr")
	if err != nil {
		return r, err
	}
	n, err := call("last_result_len")
	if err != nil {
		return r, err
	}
	data, ok := mod.Memory().Read(ptr, n)
	if !ok || n > 128<<20 {
		return r, errors.New("OneNote 解析结果无效或过大。")
	}
	if method == "extract_onepkg" {
		// CAB metadata is delivered through callbacks. The JSON entry list is
		// distinct from parse_onetoc2's ordered string array.
		var cab struct {
			OK    bool
			Error string
		}
		err = json.Unmarshal(data, &cab)
		r.OK, r.Error = cab.OK, cab.Error
	} else {
		err = json.Unmarshal(data, &r)
	}
	if err != nil {
		return r, err
	}
	r.Warnings = append(r.Warnings, out.warnings...)
	return r, nil
}
