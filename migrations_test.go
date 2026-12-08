package main

import (
	"database/sql"
	"path/filepath"
	"strings"
	"testing"
)

func TestMigrationRollbackOnDuplicateEnabledNames(t *testing.T) {
	path := filepath.Join(t.TempDir(), "legacy.sqlite")
	db, err := sql.Open("sqlite3", path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	_, err = db.Exec(`CREATE TABLE hosts (id TEXT PRIMARY KEY, name TEXT NOT NULL, pubkey TEXT NOT NULL, enabled INTEGER NOT NULL);
		INSERT INTO hosts VALUES ('a','laptop','key-a',1), ('b','laptop','key-b',1)`)
	if err != nil {
		t.Fatal(err)
	}

	s, err := openAuthStore(path)
	if err == nil {
		s.Close()
		t.Fatal("accepted duplicate enabled host names")
	}
	if !strings.Contains(err.Error(), "0002_unique_enabled_host_names.sql") {
		t.Fatal(err)
	}
	var enabled, objects int
	err = db.QueryRow(`SELECT (SELECT count(*) FROM hosts WHERE name='laptop' AND enabled=1),
		(SELECT count(*) FROM sqlite_schema WHERE name IN ('schema_migrations','challenges','tickets','hosts_enabled_name'))`).Scan(&enabled, &objects)
	if err != nil || enabled != 2 || objects != 0 {
		t.Fatalf("expected unchanged legacy database: enabled=%d new objects=%d err=%v", enabled, objects, err)
	}
}

func TestMigrationRejectsChecksumDrift(t *testing.T) {
	path := filepath.Join(t.TempDir(), "auth.sqlite")
	s := testAuthStore(t, path)
	if _, err := s.db.Exec(`UPDATE schema_migrations SET checksum='different' WHERE version=1`); err != nil {
		t.Fatal(err)
	}
	other, err := openAuthStore(path)
	if err == nil {
		other.Close()
		t.Fatal("accepted modified migration")
	}
	if !strings.Contains(err.Error(), "checksum mismatch: 0001_auth_store.sql") {
		t.Fatal(err)
	}
}
