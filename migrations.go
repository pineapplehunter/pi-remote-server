package main

import (
	"crypto/sha256"
	"database/sql"
	"embed"
	"fmt"
	"regexp"
	"strconv"
)

//go:embed migrations/*.sql
var migrationFiles embed.FS

var migrationName = regexp.MustCompile(`^([0-9]{4})_[a-z0-9]+(_[a-z0-9]+)*\.sql$`)

// Safe to surface on startup: only embedded filenames and numeric versions,
// never values or error messages from the authorization database.
type migrationIssue string

func (e migrationIssue) Error() string { return string(e) }

type migration struct {
	version             int
	name, checksum, sql string
}

func loadMigrations() ([]migration, error) {
	entries, err := migrationFiles.ReadDir("migrations") // sorted by filename
	if err != nil {
		return nil, err
	}
	var migrations []migration
	var previous int
	for _, entry := range entries {
		name := entry.Name()
		match := migrationName.FindStringSubmatch(name)
		if match == nil {
			return nil, fmt.Errorf("invalid migration filename: %s", name)
		}
		version, _ := strconv.Atoi(match[1]) // exactly four digits
		if version <= previous {
			return nil, fmt.Errorf("migration %s must have a positive, unique version", name)
		}
		previous = version
		body, err := migrationFiles.ReadFile("migrations/" + name)
		if err != nil {
			return nil, err
		}
		migrations = append(migrations, migration{version, name, fmt.Sprintf("%x", sha256.Sum256(body)), string(body)})
	}
	return migrations, nil
}

func migrateAuthStore(db *sql.DB) error {
	files, err := loadMigrations()
	if err != nil {
		return err
	}
	// openAuthStore's _txlock=immediate serializes the history check and all
	// pending changes, including adoption of an untracked database.
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
		version INTEGER PRIMARY KEY, filename TEXT NOT NULL, checksum TEXT NOT NULL,
		applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`); err != nil {
		return err
	}
	rows, err := tx.Query(`SELECT version, filename, checksum FROM schema_migrations ORDER BY version`)
	if err != nil {
		return err
	}
	defer rows.Close()
	// Applied history must be an exact prefix of this binary's migrations.
	applied := 0
	for rows.Next() {
		var version int
		var name, checksum string
		if err := rows.Scan(&version, &name, &checksum); err != nil {
			return err
		}
		if applied >= len(files) || files[applied].version != version || files[applied].name != name {
			return migrationIssue(fmt.Sprintf("unexpected migration history at applied version %d", version))
		}
		if files[applied].checksum != checksum {
			return migrationIssue("migration checksum mismatch: " + files[applied].name)
		}
		applied++
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for _, m := range files[applied:] {
		if _, err := tx.Exec(m.sql); err != nil {
			return fmt.Errorf("%w: %w", migrationIssue("failed to apply "+m.name), err)
		}
		if _, err := tx.Exec(`INSERT INTO schema_migrations (version, filename, checksum) VALUES (?, ?, ?)`, m.version, m.name, m.checksum); err != nil {
			return fmt.Errorf("%w: %w", migrationIssue("failed to record "+m.name), err)
		}
	}
	return tx.Commit()
}
