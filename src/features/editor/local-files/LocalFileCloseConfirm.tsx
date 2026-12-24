import { Modal } from "../../../components/Modal";

export function UnsavedLocalCloseModal({
  open,
  fileName,
  saving,
  onSaveAndClose,
  onDiscardAndClose,
  onCancel,
}: {
  open: boolean;
  fileName: string;
  saving?: boolean;
  onSaveAndClose(): void;
  onDiscardAndClose(): void;
  onCancel(): void;
}) {
  return (
    <Modal open={open} label="未保存的本地文档" onClose={onCancel} className="confirm">
      <h2>关闭前是否保存更改？</h2>
      <p>
        「{fileName}」还有未写回磁盘的修改。关闭文档只会将它从「本地文件」列表移除，<strong>不会删除电脑上的原文件</strong>。
      </p>
      <div className="local-ws__confirm-actions">
        <button type="button" className="btn" disabled={saving} onClick={onCancel}>
          取消
        </button>
        <button type="button" className="btn" disabled={saving} onClick={onDiscardAndClose}>
          不保存并关闭
        </button>
        <button type="button" className="btn btn--primary" disabled={saving} onClick={onSaveAndClose}>
          {saving ? "保存中…" : "保存并关闭"}
        </button>
      </div>
    </Modal>
  );
}
