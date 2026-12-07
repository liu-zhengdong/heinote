import {
  FileArchive,
  FileAudio,
  FileCode2,
  FileImage,
  FileSpreadsheet,
  FileText,
  FileVideo,
  Paperclip,
} from "lucide-react";
import { fileCategory, type FileCategory } from "../../core/files";

const CATEGORY_COLORS: Readonly<Record<FileCategory, string>> = {
  pdf: "var(--text-red, #c93b3b)",
  video: "var(--text-purple, #7c4dff)",
  audio: "var(--text-pink, #c43b7f)",
  code: "var(--text-blue, #2b6cb0)",
  spreadsheet: "var(--text-green, #2a7b4f)",
  document: "var(--text-blue, #2b6cb0)",
  archive: "var(--text-orange, #b9641b)",
  text: "var(--ink-2)",
  image: "var(--text-blue, #2b6cb0)",
  other: "var(--ink-2)",
};

export function FileCategoryIcon({
  file,
  size = 16,
  className,
}: {
  file: { name?: string; path?: string; type?: string };
  size?: number;
  className?: string;
}) {
  const category = fileCategory(file);
  const style = { color: CATEGORY_COLORS[category], flexShrink: 0 as const };
  switch (category) {
    case "pdf":
    case "document":
    case "text":
      return <FileText size={size} className={className} style={style} aria-hidden="true" />;
    case "video":
      return <FileVideo size={size} className={className} style={style} aria-hidden="true" />;
    case "audio":
      return <FileAudio size={size} className={className} style={style} aria-hidden="true" />;
    case "code":
      return <FileCode2 size={size} className={className} style={style} aria-hidden="true" />;
    case "spreadsheet":
      return <FileSpreadsheet size={size} className={className} style={style} aria-hidden="true" />;
    case "archive":
      return <FileArchive size={size} className={className} style={style} aria-hidden="true" />;
    case "image":
      return <FileImage size={size} className={className} style={style} aria-hidden="true" />;
    default:
      return <Paperclip size={size} className={className} style={style} aria-hidden="true" />;
  }
}
