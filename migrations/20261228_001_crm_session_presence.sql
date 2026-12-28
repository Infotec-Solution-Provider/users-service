CREATE TABLE IF NOT EXISTS crm_session_presence_segments (
  environment_key VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  tenant_key VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  operator_id INT NOT NULL,
  auth_session_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  tab_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  started_at DATETIME NOT NULL,
  last_seen_at DATETIME NOT NULL,
  closed_at DATETIME NULL,
  PRIMARY KEY (environment_key, tenant_key, operator_id, auth_session_id, tab_id, started_at),
  KEY idx_crm_presence_operator (environment_key, tenant_key, operator_id, last_seen_at),
  KEY idx_crm_presence_cleanup (environment_key, tenant_key, last_seen_at)
) ENGINE=InnoDB;
