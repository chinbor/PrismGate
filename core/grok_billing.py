"""Read only decisive Build billing events. A zero prepaid balance alone is ambiguous."""
import sqlite3


def blocked_build_accounts(conn: sqlite3.Connection):
    columns = {row[1] for row in conn.execute("PRAGMA table_info(request_audits)")}
    if not {"id", "account_id", "status_code", "provider", "error_code"} <= columns:
        return set()
    # Ignore unrelated transport failures. A later successful Build request clears the block.
    rows = conn.execute("""
        WITH decisive AS (
            SELECT account_id, MAX(id) AS last_id
            FROM request_audits
            WHERE provider = 'grok_build' AND account_id > 0
              AND (status_code BETWEEN 200 AND 299 OR status_code = 402
                   OR error_code = 'upstream_payment_required')
            GROUP BY account_id
        )
        SELECT a.account_id FROM request_audits a JOIN decisive d ON a.id = d.last_id
        WHERE a.status_code = 402 OR a.error_code = 'upstream_payment_required'
    """)
    return {int(row[0]) for row in rows}


def apply_build_status(blocked, accounts):
    ids = {str(value) for value in blocked}
    for item in accounts:
        if str(item.get("build_id") or "") in ids:
            item["build_ready"] = False
            item["build_quota_exhausted"] = True
            item["build_error"] = "Build 付款受限（402），请检查余额与计费权限"
            item["build_quota"] = item["build_error"]
            item["quota"] = f"Web {item.get('web_quota', '—')}；{item['build_quota']}"
