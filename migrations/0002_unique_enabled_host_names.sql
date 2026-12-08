CREATE UNIQUE INDEX IF NOT EXISTS hosts_enabled_name ON hosts(name) WHERE enabled=1;
