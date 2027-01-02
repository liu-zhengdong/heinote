import {
  ChevronLeft,
  ChevronRight,
  Download,
  FileText,
  Grid2x2,
  Image as ImageIcon,
  LayoutTemplate,
  Link2,
  Play,
  Square,
  Table2,
  Type,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
} from "react";
import { useUi } from "../../../workspace/ui-context";
import { useWorkspace } from "../../../workspace/workspace-context";
import { usePages } from "../../../workspace/workspace-store";
import { pageName } from "../../../core/block-tree";
import { safeName } from "../../../core/export-names";
import {
  findSlideOfBlock,
  orderedSlides,
  slideTitleText,
} from "../../../core/slides";
import { renderSlideSvg } from "../../../core/slides-agent";
import type {
  LoadedNotePage,
  SlideLayout,
  SlideTheme,
  SlideTransition,
  StoredFile,
} from "../../../core/types";
import { LAND_EVENT, takeLanding } from "../../../core/landing";
import { ImageViewer } from "../ImageViewer";
import { notShown, showFile } from "../file-store";
import type { MediaActions } from "../MediaBlocks";
import { formatExportFeedback, saveExportFile } from "../../../platform/download";
import { SlidePresentOverlay } from "./SlidePresentOverlay";
import { SlidesFilmstrip } from "./SlidesFilmstrip";
import { SlideStage } from "./SlideStage";
import { useSlideMutations } from "./useSlideMutations";
import "./slides.css";

const LAYOUT_OPTIONS: ReadonlyArray<{ id: SlideLayout; label: string }> = [
  { id: "cover", label: "封面标题" },
  { id: "title-body", label: "标题 + 正文" },
  { id: "kpi-strip", label: "KPI 数据条" },
  { id: "brief-case", label: "左图右案例" },
  { id: "pillars", label: "四支柱台面" },
  { id: "split-left", label: "左图右文" },
  { id: "split-right", label: "右图左文" },
  { id: "big-media", label: "大图 + 底部说明" },
  { id: "two-col", label: "双栏对比" },
  { id: "table", label: "数据表格" },
  { id: "blank", label: "空白画板" },
];

export interface SlidesPageProps {
  page: LoadedNotePage;
  readOnly?: boolean;
  shareToken?: string;
}

export function SlidesPage({ page: pageProp, readOnly = false, shareToken }: SlidesPageProps) {
  const { platform, applyBlockMutations, updatePage } = useWorkspace();
  const { toast } = useUi();
  const pages = usePages();
  const page = (pages[pageProp.id] as LoadedNotePage | undefined) ?? pageProp;

  const slides = useMemo(() => orderedSlides(page.block_tree), [page.block_tree]);
  const [activeSlideId, setActiveSlideId] = useState<string>(() => slides[0]?.id ?? "");
  const [selectedElId, setSelectedElId] = useState<string | null>(null);
  const [editingElId, setEditingElId] = useState<string | null>(null);
  const [flashingElId, setFlashingElId] = useState<string | null>(null);
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);
  const [gridOpen, setGridOpen] = useState(false);
  const [presentOpen, setPresentOpen] = useState(false);
  const [layoutMenu, setLayoutMenu] = useState<{ mode: "add" | "relayout"; x: number; y: number } | null>(null);
  const [previewImage, setPreviewImage] = useState<StoredFile | null>(null);
  const [exportingPptx, setExportingPptx] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const currentSlide = slides.find((s) => s.id === activeSlideId) ?? slides[0];
  const currentIdx = currentSlide ? slides.findIndex((s) => s.id === currentSlide.id) : 0;

  useEffect(() => {
    if (!currentSlide && slides[0]) setActiveSlideId(slides[0].id);
  }, [currentSlide, slides]);

  // Listen to comment / search LAND_EVENT to jump straight to the referenced slide & flash element
  useEffect(() => {
    const applyLanding = () => {
      const target = takeLanding(page.id);
      if (!target) return;
      const ownerSlide = findSlideOfBlock(page.block_tree, target.blockId);
      if (!ownerSlide) return;
      setActiveSlideId(ownerSlide.id);
      setGridOpen(false);
      if (target.blockId !== ownerSlide.id) {
        setFlashingElId(target.blockId);
        window.setTimeout(() => setFlashingElId(null), 1500);
      }
    };
    applyLanding();
    window.addEventListener(LAND_EVENT, applyLanding);
    return () => window.removeEventListener(LAND_EVENT, applyLanding);
  }, [page.block_tree, page.id]);

  const mediaActions = useMemo<MediaActions>(() => ({
    showFile: (file, which) => (platform ? showFile(platform.files, file, which) : notShown()),
    pickFile: () => {},
    downloadFile: () => {},
    retryUpload: () => {},
  }), [platform]);

  const deckTheme: SlideTheme = page.slides?.theme ?? "paper";
  const deckTransition: SlideTransition = page.slides?.transition ?? "fade";
  const showPublicNotes = Boolean(page.slides?.show_public_notes);

  const updateDeckConfig = useCallback((patch: Partial<NonNullable<LoadedNotePage["slides"]>>) => {
    if (readOnly) return;
    updatePage(page.id, {
      slides: { theme: deckTheme, ratio: "16:9", transition: deckTransition, show_public_notes: showPublicNotes, ...patch },
    });
  }, [deckTheme, deckTransition, page.id, readOnly, showPublicNotes, updatePage]);

  const muts = useSlideMutations({
    page, pages, slides, currentSlide, readOnly, platform, selectedElId,
    applyBlockMutations, setActiveSlideId, setSelectedElId, setEditingElId, setLayoutMenu, toast,
  });

  const handleExportPptx = useCallback(async () => {
    if (exportingPptx || !platform) return;
    setExportingPptx(true);
    try {
      const { buildSlidesPptx, PPTX_MIME } = await import("../../../core/export-pptx");
      const built = await buildSlidesPptx(page, {
        loadFile: async (file) => {
          try {
            const blob = await platform.files.read(file.path, { spaceId: file.space });
            return { bytes: new Uint8Array(await blob.arrayBuffer()), mime: file.type || blob.type || "application/octet-stream" };
          } catch {
            return null;
          }
        },
      });
      const result = await saveExportFile(new Blob([new Uint8Array(built.bytes)], { type: PPTX_MIME }), `${safeName(pageName(page))}.pptx`);
      if (result.status === "cancelled") return;
      const detail = built.missing.length ? `${built.missing.length} 个图片缺失` : undefined;
      const feedback = formatExportFeedback(result, { detail, onRevealError: (msg) => toast(msg, "error") });
      if (feedback) toast(feedback.message, built.missing.length ? "info" : "success", feedback.action ? { action: feedback.action } : undefined);
    } catch (reason) {
      toast(reason instanceof Error ? reason.message : "导出 PPTX 失败，请重试。", "error");
    } finally {
      setExportingPptx(false);
    }
  }, [exportingPptx, page, platform, toast]);

  const handleDrop = useCallback((e: DragEvent<HTMLDivElement>) => {
    if (readOnly || !e.dataTransfer.files?.length) return;
    e.preventDefault();
    void muts.handleUploadImageFiles(e.dataTransfer.files);
  }, [muts, readOnly]);

  if (!currentSlide) return null;

  return (
    <div
      className="slides-root"
      onDragOver={(e) => { if (!readOnly && e.dataTransfer.types.includes("Files")) e.preventDefault(); }}
      onDrop={handleDrop}
      onClick={() => { if (layoutMenu) setLayoutMenu(null); }}
    >
      {!readOnly ? (
        <SlidesTopBar
          gridOpen={gridOpen}
          deckTheme={deckTheme}
          deckTransition={deckTransition}
          showPublicNotes={showPublicNotes}
          exportingPptx={exportingPptx}
          onToggleGrid={() => setGridOpen((v) => !v)}
          onUpdateDeckConfig={updateDeckConfig}
          onExportPptx={() => void handleExportPptx()}
          onStartPresent={() => setPresentOpen(true)}
        />
      ) : null}

      <div className="slides-body">
        {gridOpen ? (
          <div className="slides-grid-overview">
            {slides.map((s, idx) => (
              <div
                key={s.id}
                className={`slides-grid-card ${s.id === currentSlide.id ? "is-active" : ""}`}
                role="button"
                tabIndex={0}
                onClick={() => { setActiveSlideId(s.id); setGridOpen(false); }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    setActiveSlideId(s.id);
                    setGridOpen(false);
                  }
                }}
              >
                <div className="slides-thumb__box" dangerouslySetInnerHTML={{ __html: renderSlideSvg(page, idx + 1) ?? "" }} />
                <div style={{ fontSize: 12.5, fontWeight: 600, color: "var(--ink-strong)" }}>
                  {idx + 1}. {slideTitleText(s, idx)}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <>
            {!readOnly ? (
              <SlidesFilmstrip
                page={page}
                slides={slides}
                activeSlideId={currentSlide.id}
                collapsed={railCollapsed}
                readOnly={readOnly}
                onToggleCollapse={() => setRailCollapsed((v) => !v)}
                onSelectSlide={(id) => { setActiveSlideId(id); setSelectedElId(null); setEditingElId(null); }}
                onOpenAddMenu={(anchor) => setLayoutMenu({ mode: "add", ...anchor })}
                onDuplicateSlide={muts.handleDuplicateSlide}
                onDeleteSlide={muts.handleDeleteSlide}
              />
            ) : null}

            <SlideStage
              page={page}
              slide={currentSlide}
              slideIndex={currentIdx}
              slideCount={slides.length}
              readOnly={readOnly}
              shareToken={shareToken}
              mediaActions={mediaActions}
              selectedElId={selectedElId}
              editingElId={editingElId}
              flashingElId={flashingElId}
              railCollapsed={railCollapsed}
              onSelectEl={setSelectedElId}
              onStartEditEl={setEditingElId}
              onStopEditEl={() => setEditingElId(null)}
              onMoveFrame={muts.handleMoveFrame}
              onUpdateTableCell={muts.handleUpdateTableCell}
              onUpdateShapeText={muts.handleUpdateShapeText}
              onCycleCardColor={muts.handleCycleCardColor}
              onCycleCardAlign={muts.handleCycleCardAlign}
              onToggleImageFrame={muts.handleToggleImageFrame}
              onBringFront={muts.handleBringFront}
              onSendBack={muts.handleSendBack}
              onDuplicateEl={muts.handleDuplicateEl}
              onDeleteEl={muts.handleDeleteEl}
              onPreviewImage={setPreviewImage}
            />

            {notesOpen ? (
              <div className="slides-notes-pop">
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 12, fontWeight: 600, color: "var(--ink-2)" }}>
                  <span>第 {currentIdx + 1} 页 · 演讲者备注</span>
                  <button type="button" className="slides-btn" style={{ height: 22 }} onClick={() => setNotesOpen(false)} aria-label="收起备注">
                    <X size={13} />
                  </button>
                </div>
                {readOnly ? (
                  <div style={{ fontSize: 13, lineHeight: 1.65, whiteSpace: "pre-wrap" }}>
                    {currentSlide.slide?.notes?.trim() || "本页暂无讲稿备注"}
                  </div>
                ) : (
                  <textarea
                    className="slides-notes-textarea"
                    value={currentSlide.slide?.notes ?? ""}
                    placeholder="写下这一页的讲演要点（支持轻 Markdown，放映时在演讲者视图中可见）…"
                    onChange={(e) => muts.handleNotesChange(e.target.value)}
                  />
                )}
              </div>
            ) : null}

            <SlidesDock
              readOnly={readOnly}
              currentIdx={currentIdx}
              slideCount={slides.length}
              notesOpen={notesOpen}
              showPublicNotes={showPublicNotes}
              onInsert={muts.handleInsertElement}
              onPickImages={() => fileInputRef.current?.click()}
              onOpenRelayout={(x, y) => setLayoutMenu({ mode: "relayout", x, y })}
              onToggleNotes={() => setNotesOpen((v) => !v)}
              onPrev={() => currentIdx > 0 && setActiveSlideId(slides[currentIdx - 1].id)}
              onNext={() => currentIdx < slides.length - 1 && setActiveSlideId(slides[currentIdx + 1].id)}
              onStartPresent={() => setPresentOpen(true)}
            />
          </>
        )}
      </div>

      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        multiple
        hidden
        onChange={(e) => {
          if (e.target.files?.length) void muts.handleUploadImageFiles(e.target.files);
          e.target.value = "";
        }}
      />

      {layoutMenu ? (
        <div
          className="slides-layout-pop"
          style={{ left: layoutMenu.x, top: layoutMenu.y }}
          onClick={(e) => e.stopPropagation()}
        >
          {LAYOUT_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              className="slides-layout-opt"
              onClick={() => (layoutMenu.mode === "add" ? muts.handleAddSlide(opt.id) : muts.handleRelayoutSlide(opt.id))}
            >
              {opt.label}
            </button>
          ))}
        </div>
      ) : null}

      {presentOpen ? (
        <SlidePresentOverlay
          page={page}
          slides={slides}
          activeSlideId={currentSlide.id}
          shareToken={shareToken}
          mediaActions={mediaActions}
          allowPresenterView={!readOnly || showPublicNotes}
          onSelectSlide={setActiveSlideId}
          onExit={() => setPresentOpen(false)}
          onPreviewImage={setPreviewImage}
        />
      ) : null}

      {previewImage ? (
        <ImageViewer file={previewImage} actions={mediaActions} onClose={() => setPreviewImage(null)} />
      ) : null}
    </div>
  );
}

function SlidesTopBar({
  gridOpen, deckTheme, deckTransition, showPublicNotes, exportingPptx,
  onToggleGrid, onUpdateDeckConfig, onExportPptx, onStartPresent,
}: {
  gridOpen: boolean;
  deckTheme: SlideTheme;
  deckTransition: SlideTransition;
  showPublicNotes: boolean;
  exportingPptx: boolean;
  onToggleGrid(): void;
  onUpdateDeckConfig(patch: Partial<NonNullable<LoadedNotePage["slides"]>>): void;
  onExportPptx(): void;
  onStartPresent(): void;
}) {
  return (
    <div className="slides-topbar">
      <div className="slides-topbar__group">
        <button type="button" className={`slides-btn ${gridOpen ? "is-active" : ""}`} onClick={onToggleGrid}>
          <Grid2x2 size={14} />
          <span>{gridOpen ? "返回单页" : "网格总览"}</span>
        </button>
        <span className="slides-sep" />
        <span style={{ fontSize: 12, color: "var(--ink-3)" }}>主题</span>
        {(["paper", "sand", "ink", "brief"] as const).map((t) => (
          <button
            key={t}
            type="button"
            className={`slides-theme-dot ${deckTheme === t ? "is-active" : ""}`}
            style={{
              background: t === "paper"
                ? "#ffffff"
                : t === "sand"
                  ? "#f4ecdc"
                  : t === "brief"
                    ? "linear-gradient(135deg, #b81d24 52%, #ffffff 52%)"
                    : "#1a1a18",
            }}
            title={t === "paper" ? "纯白极简" : t === "sand" ? "暖纸" : t === "brief" ? "咨询汇报" : "深炭黑"}
            aria-label={`切换主题 ${t}`}
            onClick={() => onUpdateDeckConfig({ theme: t })}
          />
        ))}
        <span className="slides-sep" />
        <select
          className="slides-select"
          aria-label="翻页动画"
          value={deckTransition}
          onChange={(e) => onUpdateDeckConfig({ transition: e.target.value as SlideTransition })}
        >
          <option value="fade">淡入淡出</option>
          <option value="slide">轻推入</option>
          <option value="zoom">柔和缩放</option>
          <option value="none">无动效</option>
        </select>
        <button
          type="button"
          className={`slides-btn ${showPublicNotes ? "is-active" : ""}`}
          onClick={() => onUpdateDeckConfig({ show_public_notes: !showPublicNotes })}
          title="控制公开分享链接中观众是否可展开演讲者备注"
        >
          <span>公开讲稿：{showPublicNotes ? "开" : "关"}</span>
        </button>
      </div>
      <div className="slides-topbar__group">
        <button type="button" className="slides-btn" disabled={exportingPptx} onClick={onExportPptx} title="导出为可编辑 PowerPoint (.pptx)">
          <Download size={13} />
          <span>{exportingPptx ? "导出中…" : "导出 PPTX"}</span>
        </button>
        <button type="button" className="slides-btn slides-btn--primary" onClick={onStartPresent}>
          <Play size={13} />
          <span>全屏放映</span>
        </button>
      </div>
    </div>
  );
}

function SlidesDock({
  readOnly, currentIdx, slideCount, notesOpen, showPublicNotes,
  onInsert, onPickImages, onOpenRelayout, onToggleNotes, onPrev, onNext, onStartPresent,
}: {
  readOnly: boolean;
  currentIdx: number;
  slideCount: number;
  notesOpen: boolean;
  showPublicNotes: boolean;
  onInsert(kind: "card" | "table" | "shape" | "arrow"): void;
  onPickImages(): void;
  onOpenRelayout(x: number, y: number): void;
  onToggleNotes(): void;
  onPrev(): void;
  onNext(): void;
  onStartPresent(): void;
}) {
  if (!readOnly) {
    return (
      <div className="slides-dock">
        <button type="button" className="slides-btn" onClick={() => onInsert("card")}><Type size={14} /><span>文字</span></button>
        <button type="button" className="slides-btn" onClick={onPickImages}><ImageIcon size={14} /><span>图片</span></button>
        <button type="button" className="slides-btn" onClick={() => onInsert("table")}><Table2 size={14} /><span>表格</span></button>
        <button type="button" className="slides-btn" onClick={() => onInsert("shape")}><Square size={14} /><span>标注框</span></button>
        <button type="button" className="slides-btn" onClick={() => onInsert("arrow")}><Link2 size={14} /><span>指图箭头</span></button>
        <span className="slides-sep" />
        <button
          type="button"
          className="slides-btn"
          onClick={(e) => {
            e.stopPropagation();
            const r = e.currentTarget.getBoundingClientRect();
            onOpenRelayout(Math.max(12, r.left - 80), Math.max(12, r.top - 290));
          }}
        >
          <LayoutTemplate size={14} /><span>换版式</span>
        </button>
        <button type="button" className={`slides-btn ${notesOpen ? "is-active" : ""}`} onClick={onToggleNotes}>
          <FileText size={14} /><span>备注</span>
        </button>
      </div>
    );
  }
  return (
    <div className="slides-dock">
      <button type="button" className="slides-btn" disabled={currentIdx <= 0} onClick={onPrev} aria-label="上一页">
        <ChevronLeft size={15} />
      </button>
      <span style={{ fontFamily: "var(--heinote-font-code)", fontSize: 12, padding: "0 6px" }}>
        {currentIdx + 1} / {slideCount}
      </span>
      <button type="button" className="slides-btn" disabled={currentIdx >= slideCount - 1} onClick={onNext} aria-label="下一页">
        <ChevronRight size={15} />
      </button>
      {showPublicNotes ? (
        <>
          <span className="slides-sep" />
          <button type="button" className={`slides-btn ${notesOpen ? "is-active" : ""}`} onClick={onToggleNotes}>
            <FileText size={14} /><span>讲稿</span>
          </button>
        </>
      ) : null}
      <span className="slides-sep" />
      <button type="button" className="slides-btn slides-btn--primary" onClick={onStartPresent}>
        <Play size={13} /><span>全屏放映</span>
      </button>
    </div>
  );
}
