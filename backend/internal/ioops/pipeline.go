package ioops

import (
	"context"
	"errors"
	"log"
	"os"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
)

type pageBuild struct {
	ID, Title, ParentID, Kind string
	Blocks                    []row
	Fields                    row
}
type builder struct {
	s         *Service
	ctx       context.Context
	job       *importJob
	sharedTop bool
	pages     []*pageBuild
	report    row
	files     []stagedFile
}

func (b *builder) setReport(key string, value any) {
	b.report[key] = value
}

func (b *builder) setReportFields(fields row) {
	for k, v := range fields {
		b.report[k] = v
	}
}

func (b *builder) appendReportString(key, value string, limit int) {
	items, _ := b.report[key].([]string)
	if limit > 0 && len(items) >= limit {
		return
	}
	b.report[key] = append(items, value)
}

func blockRow(block core.Block) row { return core.StoredBlockRecord(block) }
func treeRows(tree core.BlockTree) []row {
	blocks := make([]row, 0, len(tree.ByID))
	for _, block := range tree.ByID {
		blocks = append(blocks, blockRow(*block))
	}
	return blocks
}
func blockID() string { return newID("block") }
func (b *builder) progress(done, total int, phase string) error {
	if err := b.ctx.Err(); err != nil {
		return err
	}
	if b.s == nil {
		return nil
	}
	p := &b.s.imports
	p.mu.Lock()
	defer p.mu.Unlock()
	j := p.jobs[b.job.ID]
	if j == nil {
		return context.Canceled
	}
	j.Done, j.Total, j.Phase, j.Status = done, total, phase, "importing"
	j.Updated = time.Now().UnixMilli()
	b.s.notify(j, false)
	return nil
}

func (s *Service) runImports(ctx context.Context) {
	ticker := time.NewTicker(15 * time.Minute)
	defer ticker.Stop()
	p := &s.imports
	for {
		select {
		case <-ctx.Done():
			p.mu.Lock()
			for _, j := range p.jobs {
				if j.Status != "uploading" {
					if err := s.failLocked(j, "服务重启，导入中止。"); err != nil {
						log.Print(err)
					}
				}
			}
			p.mu.Unlock()
			return
		case <-ticker.C:
			p.mu.Lock()
			s.expireLocked()
			p.mu.Unlock()
		case <-p.wake:
			for ctx.Err() == nil {
				p.mu.Lock()
				if len(p.queue) == 0 {
					p.mu.Unlock()
					break
				}
				j := p.jobs[p.queue[0]]
				p.queue = p.queue[1:]
				p.active.Store(true)
				work, cancel := context.WithCancel(ctx)
				j.Status, j.Phase, j.cancel = "scanning", "扫描文件…", cancel
				copyJob := *j
				s.notify(j, true)
				p.mu.Unlock()
				s.processImport(work, &copyJob)
				cancel()
			}
		}
	}
}

func (s *Service) processImport(ctx context.Context, job *importJob) {
	p := &s.imports
	b := &builder{s: s, ctx: ctx, job: job, sharedTop: job.ParentID == "" && external(job.TargetScope) != "personal" && s.Store.KnowledgeBaseQ(s.Store.DB, job.TargetScope) == nil,
		report: row{"warnings": []string{}, "unresolved": []string{}, "links": 0}}
	err := b.parse()
	p.mu.Lock()
	j := p.jobs[job.ID]
	if err == nil && j != nil && ctx.Err() == nil {
		j.Status, j.Phase = "committing", "提交记录…"
		job.Done, job.Total = j.Done, j.Total
		p.committing.Store(true)
		s.notify(j, true)
		p.mu.Unlock()
		err = b.commit()
		p.committing.Store(false)
		p.mu.Lock()
	} else if err == nil {
		err = context.Canceled
	}
	defer p.mu.Unlock()
	p.active.Store(false)
	s.cleanJob(job.ID)
	if j == nil {
		return
	}
	if err != nil {
		message := err.Error()
		if errors.Is(err, context.Canceled) {
			message = "服务重启，导入中止。"
		}
		var pathErr *os.PathError
		if errors.As(err, &pathErr) {
			message = "无法读写导入文件，请检查磁盘空间与文件权限。"
		}
		if saveErr := s.failLocked(j, message); saveErr != nil {
			log.Print(saveErr)
		}
		return
	}
	delete(p.jobs, j.ID)
	s.notify(j, true)
}

func (b *builder) parse() (err error) {
	// An invalid document must not crash an in-process desktop server.
	defer func() {
		if v := recover(); v != nil {
			log.Printf("导入解析异常 %T", v)
			err = errors.New("导入文件损坏或格式不支持。")
		}
	}()
	if b.job.Source == "onenote" {
		return b.oneNote(b.job.Path)
	}
	a, err := openArchive(b.job.Path, false)
	if err != nil {
		return err
	}
	defer a.Close()
	switch b.job.Source {
	case "folder":
		return b.folder(a.entries)
	case "obsidian":
		return b.obsidian(a.entries)
	case "notion":
		return b.notion(a.entries)
	default:
		return errors.New("不支持的导入来源。")
	}
}
