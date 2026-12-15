#!/bin/bash
# Dijalankan sekali saat volume MySQL pertama kali dibuat.
# - MYSQL_USER (migrator) : DDL penuh pada database aplikasi (dibuat otomatis oleh image).
# - MYSQL_APP_USER (app)  : hanya DML (SELECT/INSERT/UPDATE/DELETE) — runtime tidak bisa DROP/ALTER.
set -euo pipefail
mysql -uroot -p"${MYSQL_ROOT_PASSWORD}" <<SQL
CREATE USER IF NOT EXISTS '${MYSQL_APP_USER}'@'%' IDENTIFIED BY '${MYSQL_APP_PASSWORD}';
GRANT SELECT, INSERT, UPDATE, DELETE ON \`${MYSQL_DATABASE}\`.* TO '${MYSQL_APP_USER}'@'%';
CREATE DATABASE IF NOT EXISTS \`${MYSQL_DATABASE}_test\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
GRANT ALL PRIVILEGES ON \`${MYSQL_DATABASE}_test\`.* TO '${MYSQL_USER}'@'%';
FLUSH PRIVILEGES;
SQL
