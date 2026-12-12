"""Create a separately encrypted checkout backup and rehearse a restore offline."""

import argparse
import os
import sqlite3
import subprocess
import tempfile
import time
from contextlib import closing, contextmanager
from pathlib import Path

from cryptography.fernet import Fernet

from .store import digest


def check(db, key):
    row = db.execute("SELECT value FROM metadata WHERE key='key_id'").fetchone()
    if not row or row[0] != digest(key):
        raise ValueError("The credential key does not match the backup.")
    for table in ("orders", "payments", "account_links", "rs_ledger", "nt_contacts", "tk_tickets"):
        db.execute("SELECT COUNT(*) FROM " + table).fetchone()
    row = db.execute("SELECT credentials FROM orders WHERE credentials IS NOT NULL LIMIT 1").fetchone()
    if row:
        Fernet(key).decrypt(row[0].encode())


def pg_tool(binary, *args, extra=None):
    # The disposable server never inherits a source DSN, credentials or PGHOST.
    env = dict(PATH=os.environ["PATH"], LC_ALL="C", **(extra or {}))
    subprocess.run(
        [binary, *args],
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=True,
    )


@contextmanager
def scratch_postgres(folder):
    root = folder / "cluster"
    pg_tool(
        "initdb",
        "-D",
        root,
        "--auth-local=trust",
        "--auth-host=reject",
        "-U",
        "restore",
        "--encoding=UTF8",
        "--no-locale",
    )
    pg_tool(
        "pg_ctl",
        "-D",
        root,
        "-w",
        "start",
        "-o",
        f"-c listen_addresses='' -c unix_socket_directories={folder} -c unix_socket_permissions=0700",
    )
    try:
        yield {"PGHOST": str(folder), "PGUSER": "restore", "PGPORT": "5432", "PGDATABASE": "postgres"}
    finally:
        pg_tool("pg_ctl", "-D", root, "-m", "fast", "-w", "stop")


def pg_source():
    import psycopg

    url = os.environ[
        "DATABASE_URL"
        if os.getenv("STREAMBOT_DATABASE_SOURCE") == "managed"
        else "STREAMBOT_DATABASE_URL"
    ]
    fields = psycopg.conninfo.conninfo_to_dict(url)
    if not fields.get("host") or not fields.get("dbname"):
        raise ValueError("Specify a source host and database.")
    return fields


def snapshot(sqlite_path, temp):
    if sqlite_path:
        with (
            closing(sqlite3.connect(sqlite_path.resolve().as_uri() + "?mode=ro", uri=True)) as src,
            closing(sqlite3.connect(temp)) as dest,
        ):
            src.backup(dest)
    else:
        env = {("PGDATABASE" if k == "dbname" else "PG" + k.upper()): v for k, v in pg_source().items()}
        pg_tool("pg_dump", "-w", "-Fc", "--schema=stream_panel_bot_live", "-f", temp, extra=env)


def verify(archive, backup_key, credential_key, temp):
    restored = Fernet(backup_key).decrypt(archive.read_bytes())
    temp.write_bytes(restored)
    if restored.startswith(b"SQLite format 3"):
        with closing(sqlite3.connect(temp)) as db:
            if (
                db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]
                or db.execute("PRAGMA foreign_key_check").fetchone()
            ):
                raise ValueError("Integrity check failed.")
            check(db, credential_key)
        return
    if not restored.startswith(b"PGDMP"):
        raise ValueError("Unknown archive.")
    import psycopg

    with scratch_postgres(temp.parent) as env:
        pg_tool(
            "pg_restore",
            "-w",
            "--exit-on-error",
            "--no-owner",
            "--no-privileges",
            "--dbname=postgres",
            temp,
            extra=env,
        )
        with psycopg.connect(
            host=env["PGHOST"],
            hostaddr="",
            user="restore",
            port=5432,
            dbname="postgres",
            options="-c search_path=stream_panel_bot_live,pg_catalog",
        ) as db:
            check(db, credential_key)


def run(archive, sqlite_path, key, backup_key, verify_only=False):
    if key == backup_key:
        raise ValueError("Choose an independent backup encryption key.")
    with tempfile.TemporaryDirectory(prefix="stream-check-", dir="/tmp") as tmp:
        temp = Path(tmp) / "snapshot"
        if not verify_only:
            snapshot(sqlite_path, temp)
            encrypted = Fernet(backup_key).encrypt(temp.read_bytes())
            with os.fdopen(os.open(archive, os.O_CREAT | os.O_WRONLY | os.O_EXCL, 0o600), "wb") as out:
                out.write(encrypted)
                out.flush()
                os.fsync(out.fileno())
        verify(archive, backup_key, key, Path(tmp) / "restored")
    if verify_only:
        return
    stamp = str(int(time.time()))
    if sqlite_path:
        with closing(sqlite3.connect(sqlite_path.resolve().as_uri() + "?mode=rw", uri=True)) as db, db:
            db.execute("INSERT OR REPLACE INTO metadata VALUES('desk:backup',?)", (stamp,))
    else:
        import psycopg

        with psycopg.connect(**pg_source()) as db:
            db.execute(
                "INSERT INTO stream_panel_bot_live.metadata VALUES('desk:backup',%s) "
                "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                (stamp,),
            )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--sqlite", type=Path)
    source.add_argument("--postgres", action="store_true")
    source.add_argument("--verify-only", action="store_true")
    parser.add_argument("archive", type=Path)
    args = parser.parse_args()
    try:
        run(
            args.archive,
            args.sqlite,
            os.environ["STREAMBOT_CREDENTIAL_KEY"].encode(),
            os.environ["STREAMBOT_BACKUP_KEY"].encode(),
            args.verify_only,
        )
    except Exception as exc:  # noqa: BLE001 - keep connection details out of job logs
        parser.exit(
            1,
            f"Backup verification failed ({type(exc).__name__}). Check keys, permissions, database and tool versions.\n",
        )
    print("Restore and data checks passed.")


if __name__ == "__main__":
    main()
