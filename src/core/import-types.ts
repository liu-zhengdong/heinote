export type ImportSource = "obsidian" | "notion" | "onenote" | "folder";
export type OneNotePageMode = "auto" | "canvas" | "document";
export type ImportStatus = "uploading" | "queued" | "scanning" | "importing" | "committing" | "done" | "failed";

export interface ImportInitiator {
  userId: string;
  displayName: string;
  tokenId?: string;
  avatar?: string;
}

export interface ImportReportDto {
  rootPageId: string;
  parentPageId?: string;
  topLevelPageIds: string[];
  title: string;
  pages: number;
  canvasPages?: number;
  documentPages?: number;
  skippedSections?: number;
  skippedFiles?: number;
  attachments: number;
  links: number;
  unresolved: string[];
  warnings: string[];
}

export interface ImportJobDto {
  id: string;
  source: ImportSource;
  status: ImportStatus;
  phase: string;
  done: number;
  total: number;
  targetScope: string;
  parentId?: string;
  title: string;
  totalBytes: number;
  partSize: number;
  partCount: number;
  uploadedBytes: number;
  receivedParts?: number[];
  options?: { mode?: OneNotePageMode; keepRootFolder?: boolean };
  expiresAt?: number;
  result?: ImportReportDto;
  error?: string;
  created: number;
  updatedAt: number;
  dismissed?: boolean;
  initiator?: ImportInitiator;
  queuePosition?: number;
}
