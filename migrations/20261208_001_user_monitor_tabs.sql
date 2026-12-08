CREATE TABLE IF NOT EXISTS user_monitor_tabs (
  environment_key VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  tenant_key VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  auth_session_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  tab_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  operator_id INT NOT NULL,
  login_at DATETIME NULL,
  last_seen_at DATETIME NULL,
  closed_at DATETIME NULL,
  PRIMARY KEY (environment_key, tenant_key, auth_session_id, tab_id),
  KEY idx_monitor_operator (environment_key, tenant_key, operator_id, last_seen_at),
  KEY idx_monitor_cleanup (environment_key, tenant_key, last_seen_at, closed_at)
) ENGINE=InnoDB;
