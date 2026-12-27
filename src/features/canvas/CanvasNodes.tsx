import { ArrowUpRight, ExternalLink, Play } from "lucide-react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { orderedBlocks } from "../../core/block-tree";
import { normalizeEmbed, videoPictureAddress } from "../../core/embeds";
import { inlinePlainText } from "../../core/inline-content";
import type { Block, CanvasEdgeSide, CanvasExcerpt, CanvasFrame, InlineContent, LoadedNotePage, StoredFile } from "../../core/types";
import { blockFieldKey } from "../../collaboration/ot/page";
import { DocumentEditor } from "../editor/DocumentEditor";
import { FileBlock, useFileUrl, type MediaActions, type UploadState } from "../editor/MediaBlocks";
import { CELL_GRAMMAR, NAME_GRAMMAR, RichField } from "../editor/RichField";
import { ReaderBlocks, ReaderInline, type ReaderContext } from "../share/reader";

const COLORS = new Set(["gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink", "red"]);

function swatchClass(color?: string): string {
  if (!color) return "";
  const base = color.replace(/_background$/, "");
  return COLORS.has(base) ? `canvas-swatch-${base}` : "";
}

export type ResizeCorner = "nw" | "ne" | "sw" | "se";

function NodeHandles({
  block,
  readOnly,
  isSelected,
  isEditing,
  onStartResize,
  onStartConnect,
}: {
  block: Block;
  readOnly: boolean;
  isSelected: boolean;
  isEditing: boolean;
  onStartResize(event: ReactPointerEvent<HTMLElement>, block: Block, corner: ResizeCorner): void;
  onStartConnect(event: ReactPointerEvent<HTMLElement>, block: Block, side: Exclude<CanvasEdgeSide, "auto">): void;
}) {
  if (readOnly || isEditing) return null;
  const corners: ResizeCorner[] = ["nw", "ne", "sw", "se"];
  const sides: Array<Exclude<CanvasEdgeSide, "auto">> = ["top", "right", "bottom", "left"];
  return (
    <>
      {isSelected
        ? corners.map((corner) => (
            <span
              key={corner}
              className={`canvas-resize-handle canvas-resize-handle--${corner}`}
              aria-hidden="true"
              onPointerDown={(event) => {
                event.stopPropagation();
                onStartResize(event, block, corner);
              }}
            />
          ))
        : null}
      {sides.map((side) => (
        <span
          key={side}
          className={`canvas-anchor-dot canvas-anchor-dot--${side}`}
          title="拖拽连线"
          aria-hidden="true"
          onPointerDown={(event) => {
            event.stopPropagation();
            onStartConnect(event, block, side);
          }}
        />
      ))}
    </>
  );
}

function ImageMediaView({
  file,
  alt,
  readOnly,
  shareToken,
  mediaActions,
  directHref,
  onPreview,
}: {
  file: StoredFile;
  alt: string;
  readOnly: boolean;
  shareToken?: string;
  mediaActions: MediaActions;
  directHref?: string;
  onPreview?(file: StoredFile): void;
}) {
  const { url } = useFileUrl(shareToken ? undefined : file, "page", mediaActions);
  const src = directHref ?? url ?? "";
  return (
    <div className="canvas-media canvas-media--image">
      {src ? (
        <img
          className="canvas-media__img"
          src={src}
          alt={alt}
          draggable={false}
          onClick={(event) => {
            if (readOnly || !event.detail) {
              onPreview?.(file);
            }
          }}
          onDoubleClick={(event) => {
            event.stopPropagation();
            onPreview?.(file);
          }}
        />
      ) : (
        <div className="canvas-card__placeholder" style={{ padding: 12 }}>
          正在读取图片 {file.name}…
        </div>
      )}
    </div>
  );
}

export function CanvasNode({
  page,
  block,
  frame,
  isSelected,
  isEditingCard,
  isEditingLabel,
  readOnly,
  shareToken,
  readerContext,
  mediaActions,
  upload,
  progress,
  onPointerDownNode,
  onDoubleClickNode,
  onStartResize,
  onStartConnect,
  onExitCardEdit,
  onChangeLabel,
  onFinishLabelEdit,
  onPreviewImage,
  onJumpToExcerpt,
  presentState,
}: {
  page: LoadedNotePage;
  block: Block;
  frame: CanvasFrame;
  isSelected: boolean;
  isEditingCard: boolean;
  isEditingLabel: boolean;
  readOnly: boolean;
  shareToken?: string;
  readerContext: ReaderContext;
  mediaActions: MediaActions;
  upload?: UploadState;
  progress?: number;
  onPointerDownNode(event: ReactPointerEvent<HTMLElement>, block: Block): void;
  onDoubleClickNode(block: Block): void;
  onStartResize(event: ReactPointerEvent<HTMLElement>, block: Block, corner: ResizeCorner): void;
  onStartConnect(event: ReactPointerEvent<HTMLElement>, block: Block, side: Exclude<CanvasEdgeSide, "auto">): void;
  onExitCardEdit(): void;
  onChangeLabel(blockId: string, next: InlineContent): void;
  onFinishLabelEdit(): void;
  onPreviewImage?(file: StoredFile): void;
  onJumpToExcerpt?(excerpt: CanvasExcerpt): void;
  presentState?: "focused" | "dimmed";
}) {
  const isEditing = isEditingCard || isEditingLabel;
  const colorCls = swatchClass(block.color);

  const renderBody = () => {
    if (block.kind === "canvas_card") {
      const hasChildren = page.block_tree ? orderedBlocks(page.block_tree, block.id).length > 0 : false;
      const cardTitle = inlinePlainText(block.content).trim();
      const excerpt = block.excerpt;
      return (
        <div className={`canvas-card ${excerpt ? "canvas-card--excerpt" : ""} ${colorCls}`}>
          <div className="canvas-card__inner">
            {cardTitle && !isEditingCard ? (
              <div className="canvas-card__title">
                <ReaderInline content={block.content} context={readerContext} />
              </div>
            ) : null}
            {excerpt && !isEditingCard ? (
              <div className="canvas-excerpt">
                {excerpt.quote ? <div className="canvas-excerpt__quote">{excerpt.quote}</div> : null}
                <div className="canvas-excerpt__foot">
                  <span className="canvas-excerpt__src" title={excerpt.source_title || "原文档"}>
                    {excerpt.source_title || "原文档"}
                  </span>
                  {onJumpToExcerpt && excerpt.page_id ? (
                    <button
                      type="button"
                      className="canvas-excerpt__jump"
                      onPointerDown={(event) => event.stopPropagation()}
                      onClick={(event) => {
                        event.stopPropagation();
                        onJumpToExcerpt(excerpt);
                      }}
                    >
                      <ArrowUpRight size={12} />
                      <span>看原文</span>
                    </button>
                  ) : null}
                </div>
              </div>
            ) : null}
            {isEditingCard ? (
              <>
                {cardTitle ? (
                  <div className="canvas-card__title">
                    <RichField
                      grammar={NAME_GRAMMAR}
                      content={block.content}
                      className="canvas-label-field"
                      label="卡片标题"
                      placeholder="卡片标题"
                      collaboration={readOnly || shareToken ? undefined : { pageId: page.id, key: blockFieldKey(page.id, block.id) }}
                      onChange={(next) => onChangeLabel(block.id, next)}
                    />
                  </div>
                ) : null}
                <DocumentEditor
                  key={block.id}
                  page={page}
                  readOnly={readOnly}
                  subtree={{
                    rootId: block.id,
                    autoFocus: true,
                    onExit: onExitCardEdit,
                  }}
                />
              </>
            ) : hasChildren && page.block_tree ? (
              <div className="canvas-card__body">
                <ReaderBlocks tree={page.block_tree} parentId={block.id} context={readerContext} />
              </div>
            ) : cardTitle || excerpt ? null : (
              <span className="canvas-card__placeholder">双击或按 Enter 编辑内容…</span>
            )}
          </div>
        </div>
      );
    }

    if (block.kind === "canvas_group") {
      return (
        <div className={`canvas-group ${colorCls}`}>
          <div className="canvas-group__badge">
            {isEditingLabel ? (
              <RichField
                grammar={NAME_GRAMMAR}
                content={block.content}
                className="canvas-label-field"
                label="分组名称"
                placeholder="分组名称"
                focusOnMount="end"
                collaboration={readOnly || shareToken ? undefined : { pageId: page.id, key: blockFieldKey(page.id, block.id) }}
                onChange={(next) => onChangeLabel(block.id, next)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    onFinishLabelEdit();
                  }
                }}
                onBlur={onFinishLabelEdit}
              />
            ) : (
              <span>{inlinePlainText(block.content).trim() || "未命名分组"}</span>
            )}
          </div>
        </div>
      );
    }

    if (block.kind === "canvas_shape") {
      const shapeKind = block.shape?.kind ?? "rect";
      const w = Math.max(20, frame.w);
      const h = Math.max(20, frame.h);
      return (
        <div
          className={`canvas-shape ${shapeKind === "sticky" ? "canvas-shape--sticky" : ""} ${shapeKind === "sticky" ? colorCls : ""}`}
        >
          {shapeKind !== "sticky" ? (
            <svg className="canvas-shape__svg" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" aria-hidden="true">
              {shapeKind === "ellipse" ? (
                <ellipse
                  className={`canvas-shape__geom ${colorCls}`}
                  cx={w / 2}
                  cy={h / 2}
                  rx={Math.max(4, w / 2 - 1.5)}
                  ry={Math.max(4, h / 2 - 1.5)}
                  vectorEffect="non-scaling-stroke"
                />
              ) : shapeKind === "diamond" ? (
                <polygon
                  className={`canvas-shape__geom ${colorCls}`}
                  points={`${w / 2},2 ${w - 2},${h / 2} ${w / 2},${h - 2} 2,${h / 2}`}
                  vectorEffect="non-scaling-stroke"
                />
              ) : (
                <rect
                  className={`canvas-shape__geom ${colorCls}`}
                  x={1.5}
                  y={1.5}
                  width={Math.max(4, w - 3)}
                  height={Math.max(4, h - 3)}
                  rx={10}
                  ry={10}
                  vectorEffect="non-scaling-stroke"
                />
              )}
            </svg>
          ) : null}
          <div className="canvas-shape__label">
            {isEditingLabel ? (
              <RichField
                grammar={CELL_GRAMMAR}
                content={block.content}
                className="canvas-label-field"
                label="形状文字"
                placeholder="输入文字"
                focusOnMount="end"
                collaboration={readOnly || shareToken ? undefined : { pageId: page.id, key: blockFieldKey(page.id, block.id) }}
                onChange={(next) => onChangeLabel(block.id, next)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    onFinishLabelEdit();
                  } else if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault();
                    event.stopPropagation();
                    onFinishLabelEdit();
                  } else if (!event.metaKey && !event.ctrlKey) {
                    event.stopPropagation();
                  }
                }}
                onBlur={onFinishLabelEdit}
              />
            ) : (
              <span>{inlinePlainText(block.content).trim() || (shapeKind === "sticky" ? "双击写便签…" : "")}</span>
            )}
          </div>
        </div>
      );
    }

    if (block.kind === "text") {
      const imgMention = block.content.find((run) => run.mention?.kind === "image")?.mention;
      if (imgMention?.kind === "image") {
        return (
          <ImageMediaView
            file={imgMention.file}
            alt={imgMention.file.name || "画布图片"}
            readOnly={readOnly}
            shareToken={shareToken}
            mediaActions={mediaActions}
            directHref={shareToken ? readerContext.fileHref(imgMention.file) : undefined}
            onPreview={onPreviewImage}
          />
        );
      }
      const fileMention = block.content.find((run) => run.mention?.kind === "file")?.mention;
      if (fileMention?.kind === "file") {
        return (
          <div className={`canvas-media canvas-media__file-wrap ${colorCls}`}>
            <FileBlock
              block={{ ...block, kind: "file", file: fileMention.file }}
              readOnly={readOnly}
              upload={upload}
              progress={progress}
              actions={mediaActions}
            />
          </div>
        );
      }
    }

    if (block.kind === "file") {
      return (
        <div className={`canvas-media canvas-media__file-wrap ${colorCls}`}>
          <FileBlock
            block={block}
            readOnly={readOnly}
            upload={upload}
            progress={progress}
            actions={mediaActions}
          />
        </div>
      );
    }

    if (block.kind === "embed") {
      const embed = normalizeEmbed(block.embed);
      const thumb = embed?.provider === "youtube" ? videoPictureAddress(embed) : undefined;
      return (
        <div className={`canvas-media canvas-media__embed-wrap ${colorCls}`}>
          {embed ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {thumb ? (
                <div style={{ position: "relative", borderRadius: 6, overflow: "hidden", aspectRatio: "16 / 9", background: "var(--fill)" }}>
                  <img src={thumb} alt={embed.provider === "youtube" ? (embed.title || embed.url) : embed.url} style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />
                  <Play size={24} style={{ position: "absolute", top: "50%", left: "50%", transform: "translate(-50%, -50%)", color: "#fff" }} />
                </div>
              ) : null}
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                <strong style={{ fontSize: 13, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {embed.provider === "youtube" ? embed.title || "YouTube 视频" : embed.name || `@${embed.handle}`}
                </strong>
                <a
                  href={embed.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  title="打开链接"
                  onPointerDown={(event) => event.stopPropagation()}
                  style={{ color: "var(--ink-2)", display: "inline-flex" }}
                >
                  <ExternalLink size={14} />
                </a>
              </div>
              {embed.provider === "x" && embed.text ? (
                <p style={{ margin: 0, fontSize: 12.5, color: "var(--ink-2)", display: "-webkit-box", WebkitLineClamp: 3, WebkitBoxOrient: "vertical", overflow: "hidden" }}>
                  {embed.text}
                </p>
              ) : null}
            </div>
          ) : (
            <span className="canvas-card__placeholder">无效嵌入卡片</span>
          )}
        </div>
      );
    }

    return null;
  };

  return (
    <div
      data-canvas-node-id={block.id}
      data-canvas-kind={block.kind}
      className={[
        "canvas-node",
        isSelected ? "is-selected" : "",
        isEditing ? "is-editing" : "",
        presentState === "focused" ? "is-present-focus" : "",
        presentState === "dimmed" ? "is-present-dimmed" : "",
      ].filter(Boolean).join(" ")}
      style={{
        left: `${frame.x}px`,
        top: `${frame.y}px`,
        width: `${frame.w}px`,
        height: `${frame.h}px`,
        zIndex: isEditing ? 40 : (frame.z ?? (block.kind === "canvas_group" ? -10 : 10)),
      }}
      onPointerDown={(event) => onPointerDownNode(event, block)}
      onDoubleClick={(event) => {
        event.stopPropagation();
        onDoubleClickNode(block);
      }}
    >
      {renderBody()}
      <NodeHandles
        block={block}
        readOnly={readOnly}
        isSelected={isSelected}
        isEditing={isEditing}
        onStartResize={onStartResize}
        onStartConnect={onStartConnect}
      />
    </div>
  );
}
