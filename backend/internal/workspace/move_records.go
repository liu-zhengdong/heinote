package workspace

import (
	"database/sql"
	"encoding/json"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

// An UPDATE of records.scope would bypass the old scope's change-log trigger.
// Insert + delete keeps both the tombstone and destination delta observable.
func (s *Service) moveRecords(tx *sql.Tx, from, to, root string, ids []string, sharing bool) error {
	list := encodedIDs(ids)
	for _, collection := range []string{"pages", "blocks", "versions", "page_events"} {
		column := "json_extract(value,'$.page')"
		args := []any{from, collection, list}
		if collection == "pages" {
			column = "id"
			if len(ids) == 1 {
				continue
			}
		}
		predicate := " WHERE scope=? AND collection=? AND " + column + " IN (SELECT value FROM json_each(?))"
		// The root and its pointer have already been written separately.
		if collection == "pages" {
			predicate += " AND id<>?"
			args = append(args, root)
		}
		if _, err := tx.Exec(`INSERT INTO records(scope,collection,id,value) SELECT ?,collection,id,value FROM records`+predicate+
			" ON CONFLICT(scope,collection,id) DO UPDATE SET value=excluded.value", append([]any{to}, args...)...); err != nil {
			return err
		}
		if _, err := tx.Exec("DELETE FROM records"+predicate, args...); err != nil {
			return err
		}
	}
	if err := s.moveAttachments(tx, from, to, root, list, sharing); err != nil {
		return err
	}
	const where = " WHERE scope=? AND page_id IN (SELECT value FROM json_each(?))"
	if _, err := tx.Exec("UPDATE page_messages SET scope=?"+where, to, from, list); err != nil {
		return err
	}
	if _, err := tx.Exec(`INSERT INTO page_chat_reads(user_id,scope,page_id,last_read_at,last_read_message_id)
  SELECT user_id,?,page_id,last_read_at,last_read_message_id FROM page_chat_reads`+where+`
  ON CONFLICT(user_id,scope,page_id) DO UPDATE SET last_read_at=MAX(excluded.last_read_at,page_chat_reads.last_read_at),
  last_read_message_id=COALESCE(excluded.last_read_message_id,page_chat_reads.last_read_message_id)`, to, from, list); err != nil {
		return err
	}
	_, err := tx.Exec("DELETE FROM page_chat_reads"+where, from, list)
	return err
}

func removeLinks(tx *sql.Tx, scope string, ids []string) error {
	where := " WHERE scope=?"
	args := []any{scope}
	if ids != nil {
		where += " AND page_id IN (SELECT value FROM json_each(?))"
		args = append(args, encodedIDs(ids))
	}
	matching := " IN (SELECT id FROM shares" + where + ")"
	if _, err := tx.Exec("UPDATE share_join_requests SET status='revoked',resolved_at=? WHERE status='pending' AND share_id"+matching, append([]any{httpx.NowISO()}, args...)...); err != nil {
		return err
	}
	if _, err := tx.Exec("DELETE FROM site_settings WHERE key='publicHomeShareId' AND value"+matching, args...); err != nil {
		return err
	}
	_, err := tx.Exec("DELETE FROM shares"+where, args...)
	return err
}

func revokeSpace(tx *sql.Tx, scope string) error {
	if _, err := tx.Exec("DELETE FROM members WHERE space_id=? AND role!='owner'", scope); err != nil {
		return err
	}
	if _, err := tx.Exec("UPDATE invitations SET status='revoked' WHERE space_id=? AND status='pending'", scope); err != nil {
		return err
	}
	return removeLinks(tx, scope, nil)
}

// Chat files follow a page across scopes. Only an explicit share grants
// access to personal attachments referenced by the page and its blocks.
func (s *Service) moveAttachments(tx *sql.Tx, from, to, root, list string, sharing bool) error {
	query := `SELECT 'chat',id,attachments_json FROM page_messages WHERE scope=?1
    AND page_id IN (SELECT value FROM json_each(?3)) AND attachments_json!='[]'`
	owner := strings.TrimPrefix(from, "user:")
	if sharing {
		query += ` UNION ALL SELECT collection,id,value FROM records WHERE scope=?2 AND
   ((collection='pages' AND id IN (SELECT value FROM json_each(?3))) OR
    (collection='blocks' AND json_extract(value,'$.page') IN (SELECT value FROM json_each(?3))))
   AND instr(value,'"path"')>0`
	}
	rows, err := tx.Query(query, from, to, list)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var kind, id string
		var raw []byte
		if err = rows.Scan(&kind, &id, &raw); err != nil {
			return err
		}
		var value any
		if err = json.Unmarshal(raw, &value); err != nil {
			return err
		}
		changed := false
		err = walkFiles(value, func(file row) error {
			path, _ := file["path"].(string)
			if path == "" {
				return nil
			}
			if kind != "chat" {
				_, named := file["name"].(string)
				space, _ := file["space"].(string)
				if !named || file["owner"] != owner || space != "" {
					return nil
				}
				var exists bool
				if err := tx.QueryRow("SELECT EXISTS(SELECT 1 FROM files WHERE scope=? AND path=?)", from, path).Scan(&exists); err != nil || !exists {
					return err
				}
			}
			preview, _ := file["preview"].(string)
			if _, err := tx.Exec(`INSERT OR IGNORE INTO files(scope,path,type,size,hash,created_at)
       SELECT ?,path,type,size,hash,created_at FROM files WHERE scope=? AND path IN (?,?)`, to, from, path, preview); err != nil {
				return err
			}
			if strings.HasPrefix(to, "user:") {
				delete(file, "space")
			} else {
				file["space"] = to
			}
			changed = true
			return nil
		})
		if err != nil {
			return err
		}
		if !changed {
			continue
		}
		if kind == "chat" {
			buf, err := store.MarshalCanonicalJSON(value)
			if err != nil {
				return err
			}
			if _, err = tx.Exec("UPDATE page_messages SET attachments_json=? WHERE id=?", string(buf), id); err != nil {
				return err
			}
		} else {
			data, ok := value.(row)
			if !ok {
				return badInput()
			}
			if err = s.Store.PutQ(tx, to, kind, id, data); err != nil {
				return err
			}
			if kind == "pages" && id == root {
				if err = s.Store.PutQ(tx, from, kind, id, data); err != nil {
					return err
				}
			}
		}
	}
	return rows.Err()
}

func walkFiles(v any, visit func(row) error) error {
	switch item := v.(type) {
	case []any:
		for _, child := range item {
			if err := walkFiles(child, visit); err != nil {
				return err
			}
		}
	case row:
		if _, ok := item["path"]; ok {
			if err := visit(item); err != nil {
				return err
			}
		}
		for _, child := range item {
			if err := walkFiles(child, visit); err != nil {
				return err
			}
		}
	}
	return nil
}
