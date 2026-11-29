import { Modal } from "../../components/Modal";
import { pageName } from "../../core/block-tree";
import type { NotePage } from "../../core/types";

/** Confirmation modal before turning a database back into an ordinary document page. */
export function ConvertDatabaseToPageModal({
  database,
  rowCount,
  onCancel,
  onConfirm,
}: {
  database: NotePage | null;
  rowCount: number;
  onCancel(): void;
  onConfirm(): void;
}) {
  const title = database ? (pageName(database) || "Untitled") : "";
  const copy = rowCount > 0
    ? `原有 ${rowCount} 条记录将保留为「${title}」下的普通子页面，页面正文完整保留；数据库的视图与属性列定义将被移除（支持撤销恢复）。`
    : `「${title}」将变为普通空白页面，数据库的视图与属性列定义将被移除（支持撤销恢复）。`;

  return (
    <Modal open={Boolean(database)} label="转为普通页面" onClose={onCancel} className="confirm">
      <h2>{`将「${title}」转为普通页面？`}</h2>
      <p>{copy}</p>
      <div className="confirm__actions">
        <button type="button" className="btn" onClick={onCancel}>取消</button>
        <button type="button" className="btn btn--primary" onClick={onConfirm}>转为普通页面</button>
      </div>
    </Modal>
  );
}
