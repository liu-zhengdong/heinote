package db

import (
	"database/sql"
	"strings"
)

// InChunkSize bounds IN (...) placeholder batches safely below SQLite's bind parameter limit (999).
const InChunkSize = 400

// Queryer is satisfied by *sql.DB, *sql.Tx, and store.Querier.
type Queryer interface {
	Query(query string, args ...any) (*sql.Rows, error)
}

// InPlaceholders builds "?,?,?" and corresponding []any arguments for an IN (...) clause.
func InPlaceholders(items []string) (string, []any) {
	if len(items) == 0 {
		return "", nil
	}
	marks := make([]string, len(items))
	args := make([]any, len(items))
	for i, item := range items {
		marks[i] = "?"
		args[i] = item
	}
	return strings.Join(marks, ","), args
}

// QueryInChunks executes `prefixSQL + marks + suffixSQL` across InChunkSize-sized slices of items,
// invoking scan once per returned row.
func QueryInChunks(
	q Queryer,
	prefixSQL, suffixSQL string,
	prefixArgs []any,
	items []string,
	suffixArgs []any,
	scan func(*sql.Rows) error,
) error {
	if len(items) == 0 {
		return nil
	}
	for i := 0; i < len(items); i += InChunkSize {
		end := min(i+InChunkSize, len(items))
		marks, idArgs := InPlaceholders(items[i:end])
		args := make([]any, 0, len(prefixArgs)+len(idArgs)+len(suffixArgs))
		args = append(args, prefixArgs...)
		args = append(args, idArgs...)
		args = append(args, suffixArgs...)
		// catscoop:allow SQLite 绑定参数上限分片批量 IN 查询（每批 400 条）
		rows, err := q.Query(prefixSQL+marks+suffixSQL, args...)
		if err != nil {
			return err
		}
		for rows.Next() {
			if err := scan(rows); err != nil {
				rows.Close()
				return err
			}
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
	}
	return nil
}
