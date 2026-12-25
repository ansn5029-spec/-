"""
TOEZ 번호 없는 QR 웨이팅 — Flask + SQLite 단일 서버.

- 손님: /  (QR 접속 → 인원수·호출 이름만 입력)  ·  /t/<token>  (내 대기표)
- 사장님: /owner  (OWNER_PIN 로그인 → 호출/입장/패스/접수 마감/초기화)
- 인쇄물: /qr  (매장 부착용 손님 QR 안내판, /api/qr.svg 가 현재 접속 주소로 QR 생성)
          /qr-owner  (사장님 전용 카운터 QR, /api/qr.svg?target=owner → /owner 주소)

개인정보 수집 0개: 전화번호·이메일 없이 '호출 이름 + 인원수'만 저장한다.
예상 대기(분)는 계산하지 않는다: 현재 대기 팀수 · 내 앞 팀 · 호출 후 5분 카운트다운만.
"""
from __future__ import annotations

import hmac
import mimetypes
import os
import re
import secrets
import sqlite3
import threading
import time
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from functools import wraps
from pathlib import Path

from flask import Flask, jsonify, redirect, render_template, request, session, url_for
from werkzeug.middleware.proxy_fix import ProxyFix

try:
    from zoneinfo import ZoneInfo

    KST = ZoneInfo("Asia/Seoul")
except Exception:  # pragma: no cover - zoneinfo missing
    KST = timezone(timedelta(hours=9))

mimetypes.add_type("font/woff2", ".woff2")
mimetypes.add_type("application/manifest+json", ".webmanifest")

BASE_DIR = Path(__file__).resolve().parent
DB_PATH = Path(os.environ.get("DB_PATH") or (BASE_DIR / "data" / "toez_waiting.db"))

OWNER_PIN = os.environ.get("OWNER_PIN") or "1234"
DEFAULT_PIN = "1234"
CALL_WINDOW_SECONDS = max(5, int(os.environ.get("CALL_WINDOW_SECONDS") or 300))
NAME_MAX = 12
PARTY_MIN, PARTY_MAX = 1, 6

# 한 IP(매장 와이파이 공유 IP 포함)에서 10분에 새로 뽑을 수 있는 대기표 수. 0이면 제한 없음.
RATE_LIMIT_TICKETS = int(os.environ.get("RATE_LIMIT_TICKETS", "60"))
RATE_WINDOW_SECONDS = 600
LOGIN_MAX_FAILS = 5
LOGIN_LOCK_SECONDS = 60

HISTORY_LIMIT = 40
TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{16,64}$")
TERMINAL_STATUSES = ("seated", "passed", "cancelled")

app = Flask(__name__)
app.wsgi_app = ProxyFix(app.wsgi_app, x_for=1, x_proto=1, x_host=1)
app.json.ensure_ascii = False
app.config.update(
    SESSION_COOKIE_HTTPONLY=True,
    SESSION_COOKIE_SAMESITE="Lax",
    SESSION_COOKIE_SECURE=(
        os.environ.get("COOKIE_SECURE", "1" if os.environ.get("RENDER") else "0") == "1"
    ),
    PERMANENT_SESSION_LIFETIME=timedelta(hours=12),
)


# --------------------------------------------------------------------------
# 시간 / 공통 유틸
# --------------------------------------------------------------------------
def now_kst() -> datetime:
    return datetime.now(KST).replace(microsecond=0)


def iso(dt: datetime) -> str:
    return dt.isoformat(timespec="seconds")


def parse_iso(value: str | None) -> datetime | None:
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(value)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=KST)
    return dt


def seq_code(seq: int) -> str:
    return f"#{int(seq):02d}"


# --------------------------------------------------------------------------
# DB
# --------------------------------------------------------------------------
SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tickets (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    token      TEXT    NOT NULL UNIQUE,
    session_id INTEGER NOT NULL,
    seq        INTEGER NOT NULL,
    name       TEXT    NOT NULL,
    party_size INTEGER NOT NULL,
    status     TEXT    NOT NULL DEFAULT 'waiting',
    created_at TEXT    NOT NULL,
    called_at  TEXT,
    closed_at  TEXT,
    call_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_tickets_session_status ON tickets(session_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_tickets_session_seq ON tickets(session_id, seq);
"""


def get_db() -> sqlite3.Connection:
    conn = sqlite3.connect(str(DB_PATH), timeout=10, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 8000")
    return conn


@contextmanager
def tx(immediate: bool = True):
    """트랜잭션 컨텍스트. 쓰기가 섞이는 요청은 immediate=True(BEGIN IMMEDIATE)로 잠근다."""
    conn = get_db()
    try:
        conn.execute("BEGIN IMMEDIATE" if immediate else "BEGIN")
        yield conn
        conn.execute("COMMIT")
    except BaseException:
        try:
            conn.execute("ROLLBACK")
        except sqlite3.Error:
            pass
        raise
    finally:
        conn.close()


def get_setting(conn: sqlite3.Connection, key: str, default: str | None = None) -> str | None:
    row = conn.execute("SELECT value FROM settings WHERE key = ?", (key,)).fetchone()
    return row["value"] if row else default


def set_setting(conn: sqlite3.Connection, key: str, value) -> None:
    conn.execute(
        "INSERT INTO settings(key, value) VALUES(?, ?) "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (key, str(value)),
    )


def init_db() -> None:
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = get_db()
    try:
        conn.execute("PRAGMA journal_mode = WAL")
        conn.executescript(SCHEMA_SQL)
        conn.execute("BEGIN IMMEDIATE")
        for key, value in (("is_open", "1"), ("session_id", "1"), ("next_seq", "1")):
            if get_setting(conn, key) is None:
                set_setting(conn, key, value)
        if get_setting(conn, "session_day") is None:
            set_setting(conn, "session_day", now_kst().date().isoformat())
        conn.execute("COMMIT")
    finally:
        conn.close()


def _load_secret_key() -> str:
    env_secret = os.environ.get("SECRET_KEY")
    if env_secret:
        return env_secret
    conn = get_db()
    try:
        conn.execute("BEGIN IMMEDIATE")
        existing = get_setting(conn, "secret_key")
        if existing is None:
            existing = secrets.token_urlsafe(48)
            set_setting(conn, "secret_key", existing)
        conn.execute("COMMIT")
        return existing
    finally:
        conn.close()


init_db()
app.secret_key = _load_secret_key()


# --------------------------------------------------------------------------
# 대기열 로직
# --------------------------------------------------------------------------
def active_count(conn: sqlite3.Connection, session_id: int) -> int:
    row = conn.execute(
        "SELECT COUNT(*) AS n FROM tickets WHERE session_id = ? AND status IN ('waiting', 'called')",
        (session_id,),
    ).fetchone()
    return int(row["n"])


def expire_called(conn: sqlite3.Connection, now: datetime) -> int:
    """호출 후 CALL_WINDOW_SECONDS가 지난 대기표는 자동 패스 처리한다."""
    session_id = int(get_setting(conn, "session_id", "1"))
    cutoff = iso(now - timedelta(seconds=CALL_WINDOW_SECONDS))
    cur = conn.execute(
        "UPDATE tickets SET status = 'passed', closed_at = ? "
        "WHERE session_id = ? AND status = 'called' AND called_at IS NOT NULL AND called_at <= ?",
        (iso(now), session_id, cutoff),
    )
    return cur.rowcount


def advance_session(conn: sqlite3.Connection, now: datetime, cancel_active: bool = False) -> None:
    """새 세션(번호 #01부터)으로 넘어간다. reset에서는 남은 대기표를 정리한다."""
    session_id = int(get_setting(conn, "session_id", "1"))
    if cancel_active:
        conn.execute(
            "UPDATE tickets SET status = 'cancelled', closed_at = ? "
            "WHERE session_id = ? AND status IN ('waiting', 'called')",
            (iso(now), session_id),
        )
    set_setting(conn, "session_id", session_id + 1)
    set_setting(conn, "next_seq", 1)
    set_setting(conn, "session_day", now.date().isoformat())


def prepare_session(conn: sqlite3.Connection, now: datetime) -> None:
    """
    모든 요청 앞에서 호출:
    1) 호출 시간이 지난 대기표를 자동 패스 처리
    2) 날짜가 바뀌었고 남은 대기가 없으면 번호를 #01부터 새로 시작
    """
    expire_called(conn, now)
    session_id = int(get_setting(conn, "session_id", "1"))
    today = now.date().isoformat()
    if get_setting(conn, "session_day") != today and active_count(conn, session_id) == 0:
        advance_session(conn, now, cancel_active=False)


def session_snapshot(conn: sqlite3.Connection, now: datetime) -> dict:
    session_id = int(get_setting(conn, "session_id", "1"))
    counts = {"waiting": 0, "called": 0, "seated": 0, "passed": 0, "cancelled": 0}
    for row in conn.execute(
        "SELECT status, COUNT(*) AS n FROM tickets WHERE session_id = ? GROUP BY status",
        (session_id,),
    ):
        if row["status"] in counts:
            counts[row["status"]] = int(row["n"])
    next_seq = int(get_setting(conn, "next_seq", "1"))
    return {
        "is_open": get_setting(conn, "is_open", "1") == "1",
        "session_id": session_id,
        "next_seq": next_seq,
        "next_seq_code": seq_code(next_seq),
        "waiting_count": counts["waiting"],
        "called_count": counts["called"],
        "counts": counts,
        "server_time": iso(now),
    }


def fetch_ticket_by_token(conn: sqlite3.Connection, token: str):
    return conn.execute("SELECT * FROM tickets WHERE token = ?", (token,)).fetchone()


def fetch_ticket_by_id(conn: sqlite3.Connection, ticket_id: int):
    return conn.execute("SELECT * FROM tickets WHERE id = ?", (ticket_id,)).fetchone()


def seconds_left_for(row, now: datetime) -> int | None:
    if row["status"] != "called":
        return None
    called_at = parse_iso(row["called_at"])
    if called_at is None:
        return None
    elapsed = (now - called_at).total_seconds()
    return max(0, int(round(CALL_WINDOW_SECONDS - elapsed)))


def ticket_view(conn: sqlite3.Connection, row, now: datetime, include_token: bool = True) -> dict:
    """손님에게 보여 줄 대기표."""
    session_id = row["session_id"]
    waiting_count = int(
        conn.execute(
            "SELECT COUNT(*) AS n FROM tickets WHERE session_id = ? AND status = 'waiting'",
            (session_id,),
        ).fetchone()["n"]
    )
    called_count = int(
        conn.execute(
            "SELECT COUNT(*) AS n FROM tickets WHERE session_id = ? AND status = 'called'",
            (session_id,),
        ).fetchone()["n"]
    )
    ahead = 0
    if row["status"] == "waiting":
        ahead = int(
            conn.execute(
                "SELECT COUNT(*) AS n FROM tickets "
                "WHERE session_id = ? AND status = 'waiting' AND seq < ?",
                (session_id, row["seq"]),
            ).fetchone()["n"]
        )
    view = {
        "id": row["id"],
        "name": row["name"],
        "party_size": row["party_size"],
        "seq": row["seq"],
        "seq_code": seq_code(row["seq"]),
        "status": row["status"],
        "created_at": row["created_at"],
        "called_at": row["called_at"],
        "closed_at": row["closed_at"],
        "call_count": row["call_count"],
        "ahead": ahead,
        "waiting_count": waiting_count,
        "called_count": called_count,
        "seconds_left": seconds_left_for(row, now),
        "call_window_seconds": CALL_WINDOW_SECONDS,
        "server_time": iso(now),
    }
    if include_token:
        view["token"] = row["token"]
    return view


def owner_view(conn: sqlite3.Connection, row, now: datetime) -> dict:
    """사장님 목록 카드용."""
    return {
        "id": row["id"],
        "name": row["name"],
        "party_size": row["party_size"],
        "seq": row["seq"],
        "seq_code": seq_code(row["seq"]),
        "status": row["status"],
        "created_at": row["created_at"],
        "called_at": row["called_at"],
        "closed_at": row["closed_at"],
        "call_count": row["call_count"],
        "seconds_left": seconds_left_for(row, now),
    }


# --------------------------------------------------------------------------
# 입력 검증
# --------------------------------------------------------------------------
def clean_name(raw) -> str | None:
    if not isinstance(raw, str):
        return None
    # 제어문자 제거 후 공백 정리
    cleaned = "".join(ch for ch in raw if ch.isprintable())
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    if len(cleaned) < 1 or len(cleaned) > NAME_MAX:
        return None
    return cleaned


def parse_party(raw) -> int | None:
    if isinstance(raw, bool):
        return None
    if isinstance(raw, int):
        value = raw
    elif isinstance(raw, str) and raw.strip().isdigit():
        value = int(raw.strip())
    else:
        return None
    if PARTY_MIN <= value <= PARTY_MAX:
        return value
    return None


def json_error(code: str, message: str, status: int, **extra):
    payload = {"ok": False, "code": code, "message": message}
    payload.update(extra)
    response = jsonify(payload)
    response.status_code = status
    if status == 429 and "retry_after" in extra:
        response.headers["Retry-After"] = str(int(extra["retry_after"]))
    return response


# --------------------------------------------------------------------------
# 간단한 메모리 레이트 리밋 (단일 프로세스 기준, 재시작 시 초기화)
# --------------------------------------------------------------------------
_rate_lock = threading.Lock()
_ticket_hits: dict[str, list[float]] = {}
_login_fails: dict[str, list[float]] = {}


def client_key() -> str:
    return request.remote_addr or "unknown"


def check_ticket_rate() -> int | None:
    """제한에 걸리면 남은 대기 초를 돌려준다."""
    if RATE_LIMIT_TICKETS <= 0:
        return None
    key = client_key()
    now = time.monotonic()
    with _rate_lock:
        hits = [t for t in _ticket_hits.get(key, []) if now - t < RATE_WINDOW_SECONDS]
        if len(hits) >= RATE_LIMIT_TICKETS:
            _ticket_hits[key] = hits
            return int(RATE_WINDOW_SECONDS - (now - hits[0]))
        hits.append(now)
        _ticket_hits[key] = hits
    return None


def release_ticket_rate() -> None:
    """등록이 실패했을 때 방금 센 1건을 돌려놓는다."""
    if RATE_LIMIT_TICKETS <= 0:
        return
    key = client_key()
    with _rate_lock:
        hits = _ticket_hits.get(key, [])
        if hits:
            hits.pop()


def login_lock_remaining() -> int:
    key = client_key()
    now = time.monotonic()
    with _rate_lock:
        fails = [t for t in _login_fails.get(key, []) if now - t < LOGIN_LOCK_SECONDS]
        _login_fails[key] = fails
        if len(fails) >= LOGIN_MAX_FAILS:
            return int(LOGIN_LOCK_SECONDS - (now - fails[0])) + 1
    return 0


def record_login_fail() -> None:
    key = client_key()
    with _rate_lock:
        _login_fails.setdefault(key, []).append(time.monotonic())


def clear_login_fails() -> None:
    with _rate_lock:
        _login_fails.pop(client_key(), None)


# --------------------------------------------------------------------------
# 페이지
# --------------------------------------------------------------------------
@app.after_request
def add_security_headers(response):
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Frame-Options", "DENY")
    response.headers.setdefault("Referrer-Policy", "no-referrer")
    response.headers.setdefault(
        "Permissions-Policy", "geolocation=(), camera=(), microphone=(), payment=()"
    )
    response.headers.setdefault(
        "Content-Security-Policy",
        "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; "
        "script-src 'self'; connect-src 'self'; font-src 'self'; manifest-src 'self'; "
        "base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    )
    if request.path.startswith("/api/"):
        response.headers.setdefault("Cache-Control", "no-store")
    return response


@app.get("/")
def guest_entry():
    return render_template(
        "guest.html",
        token="",
        call_window=CALL_WINDOW_SECONDS,
        page="entry",
    )


@app.get("/t/<token>")
def guest_ticket(token: str):
    if not TOKEN_RE.match(token or ""):
        return redirect(url_for("guest_entry"))
    response = app.make_response(
        render_template(
            "guest.html",
            token=token,
            call_window=CALL_WINDOW_SECONDS,
            page="ticket",
        )
    )
    response.headers["Cache-Control"] = "no-store"
    return response


@app.get("/owner")
def owner_page():
    response = app.make_response(
        render_template("owner.html", call_window=CALL_WINDOW_SECONDS)
    )
    response.headers["Cache-Control"] = "no-store"
    return response


@app.get("/qr")
def qr_page():
    base_url = url_for("guest_entry", _external=True)
    host = re.sub(r"^https?://", "", base_url).rstrip("/")
    return render_template("qr.html", host=host, base_url=base_url)


@app.get("/qr-owner")
def qr_owner_page():
    """사장님 전용 카운터 QR. 찍으면 바로 /owner(로그인·관리 화면)로 이동한다."""
    owner_url = url_for("owner_page", _external=True)
    owner_display = re.sub(r"^https?://", "", owner_url).rstrip("/")
    return render_template("qr_owner.html", owner_url=owner_url, owner_display=owner_display)


@app.get("/healthz")
def healthz():
    return jsonify(ok=True)


# --------------------------------------------------------------------------
# 공개 API
# --------------------------------------------------------------------------
@app.get("/api/status")
def api_status():
    now = now_kst()
    with tx() as conn:
        prepare_session(conn, now)
        snap = session_snapshot(conn, now)
    return jsonify(
        ok=True,
        is_open=snap["is_open"],
        waiting_count=snap["waiting_count"],
        called_count=snap["called_count"],
        next_seq_code=snap["next_seq_code"],
        call_window_seconds=CALL_WINDOW_SECONDS,
        server_time=snap["server_time"],
    )


@app.post("/api/tickets")
def api_create_ticket():
    if not request.is_json:
        return json_error("bad_request", "JSON 요청만 받아요.", 415)
    payload = request.get_json(silent=True) or {}

    name = clean_name(payload.get("name"))
    if name is None:
        return json_error(
            "invalid_name",
            f"호출 이름을 1~{NAME_MAX}자로 적어 주세요. (별명도 좋아요)",
            400,
        )
    party_size = parse_party(payload.get("party_size"))
    if party_size is None:
        return json_error("invalid_party", f"인원수는 {PARTY_MIN}~{PARTY_MAX}명 중에서 골라 주세요.", 400)

    retry_after = check_ticket_rate()
    if retry_after is not None:
        return json_error(
            "rate_limited",
            "잠깐 사이에 대기표가 너무 많이 만들어졌어요. 잠시 뒤 다시 시도해 주세요.",
            429,
            retry_after=retry_after,
        )

    now = now_kst()
    try:
        with tx() as conn:
            prepare_session(conn, now)
            if get_setting(conn, "is_open", "1") != "1":
                release_ticket_rate()
                return json_error(
                    "closed",
                    "지금은 현장 웨이팅 접수를 잠시 마감했어요. 잠시 뒤 다시 확인해 주세요.",
                    409,
                )
            seq = int(get_setting(conn, "next_seq", "1"))
            token = secrets.token_urlsafe(18)
            cur = conn.execute(
                "INSERT INTO tickets(token, session_id, seq, name, party_size, status, created_at) "
                "VALUES(?, ?, ?, ?, ?, 'waiting', ?)",
                (
                    token,
                    int(get_setting(conn, "session_id", "1")),
                    seq,
                    name,
                    party_size,
                    iso(now),
                ),
            )
            set_setting(conn, "next_seq", seq + 1)
            row = fetch_ticket_by_id(conn, cur.lastrowid)
            view = ticket_view(conn, row, now)
            snap = session_snapshot(conn, now)
    except sqlite3.IntegrityError:
        release_ticket_rate()
        return json_error("conflict", "방금 다른 대기표가 만들어졌어요. 다시 한 번 눌러 주세요.", 409)

    return (
        jsonify(
            ok=True,
            token=view["token"],
            seq_code=view["seq_code"],
            ticket=view,
            waiting_count=snap["waiting_count"],
            server_time=snap["server_time"],
        ),
        201,
    )


@app.get("/api/tickets/<token>")
def api_get_ticket(token: str):
    now = now_kst()
    with tx() as conn:
        prepare_session(conn, now)
        row = fetch_ticket_by_token(conn, token)
        if row is None:
            return json_error("not_found", "대기표를 찾을 수 없어요.", 404)
        view = ticket_view(conn, row, now)
    return jsonify(ok=True, ticket=view)


@app.post("/api/tickets/<token>/cancel")
def api_cancel_ticket(token: str):
    now = now_kst()
    with tx() as conn:
        prepare_session(conn, now)
        row = fetch_ticket_by_token(conn, token)
        if row is None:
            return json_error("not_found", "대기표를 찾을 수 없어요.", 404)
        if row["status"] in TERMINAL_STATUSES:
            return json_error("already_closed", "이미 닫힌 대기표예요.", 409)
        conn.execute(
            "UPDATE tickets SET status = 'cancelled', closed_at = ? WHERE id = ?",
            (iso(now), row["id"]),
        )
        row = fetch_ticket_by_token(conn, token)
        view = ticket_view(conn, row, now)
    return jsonify(ok=True, ticket=view)


# --------------------------------------------------------------------------
# 사장님 API
# --------------------------------------------------------------------------
def owner_required(fn):
    @wraps(fn)
    def wrapper(*args, **kwargs):
        if not session.get("owner"):
            return json_error("unauthorized", "사장님 로그인이 필요해요.", 401)
        return fn(*args, **kwargs)

    return wrapper


@app.post("/api/owner/login")
def api_owner_login():
    if not request.is_json:
        return json_error("bad_request", "JSON 요청만 받아요.", 415)
    remaining = login_lock_remaining()
    if remaining > 0:
        return json_error(
            "too_many_attempts",
            f"비밀번호를 여러 번 틀렸어요. {remaining}초 뒤에 다시 시도해 주세요.",
            429,
            retry_after=remaining,
        )
    payload = request.get_json(silent=True) or {}
    pin = payload.get("pin")
    if not isinstance(pin, str):
        pin = "" if pin is None else str(pin)
    pin = pin.strip()
    if not pin or not hmac.compare_digest(pin.encode("utf-8"), OWNER_PIN.encode("utf-8")):
        record_login_fail()
        return json_error("bad_pin", "비밀번호가 맞지 않아요.", 401)
    clear_login_fails()
    session.clear()
    session["owner"] = True
    session.permanent = True
    return jsonify(ok=True, pin_is_default=OWNER_PIN == DEFAULT_PIN)


@app.post("/api/owner/logout")
def api_owner_logout():
    session.clear()
    return jsonify(ok=True)


@app.get("/api/owner/tickets")
@owner_required
def api_owner_tickets():
    now = now_kst()
    with tx() as conn:
        prepare_session(conn, now)
        snap = session_snapshot(conn, now)
        session_id = snap["session_id"]
        active_rows = conn.execute(
            "SELECT * FROM tickets WHERE session_id = ? AND status IN ('waiting', 'called') "
            "ORDER BY CASE status WHEN 'called' THEN 0 ELSE 1 END, seq ASC",
            (session_id,),
        ).fetchall()
        history_rows = conn.execute(
            "SELECT * FROM tickets WHERE session_id = ? AND status IN ('seated', 'passed', 'cancelled') "
            "ORDER BY COALESCE(closed_at, created_at) DESC, id DESC LIMIT ?",
            (session_id, HISTORY_LIMIT),
        ).fetchall()
        tickets = [owner_view(conn, row, now) for row in active_rows]
        history = [owner_view(conn, row, now) for row in history_rows]
    return jsonify(
        ok=True,
        is_open=snap["is_open"],
        tickets=tickets,
        history=history,
        stats={
            "waiting": snap["counts"]["waiting"],
            "called": snap["counts"]["called"],
            "seated": snap["counts"]["seated"],
            "passed": snap["counts"]["passed"],
            "cancelled": snap["counts"]["cancelled"],
            "total": sum(snap["counts"].values()),
        },
        next_seq_code=snap["next_seq_code"],
        call_window_seconds=CALL_WINDOW_SECONDS,
        pin_is_default=(OWNER_PIN == DEFAULT_PIN),
        server_time=snap["server_time"],
    )


@app.post("/api/owner/tickets/<int:ticket_id>/action")
@owner_required
def api_owner_action(ticket_id: int):
    if not request.is_json:
        return json_error("bad_request", "JSON 요청만 받아요.", 415)
    payload = request.get_json(silent=True) or {}
    action = payload.get("action")
    if action not in ("call", "seat", "pass"):
        return json_error("invalid_action", "알 수 없는 동작이에요.", 400)

    now = now_kst()
    with tx() as conn:
        prepare_session(conn, now)
        row = fetch_ticket_by_id(conn, ticket_id)
        if row is None:
            return json_error("not_found", "대기표를 찾을 수 없어요.", 404)
        if row["status"] in TERMINAL_STATUSES:
            return json_error("invalid_state", "이미 정리된 대기표예요.", 409)
        if row["status"] not in ("waiting", "called"):
            return json_error("invalid_state", "지금 상태에서는 할 수 없는 동작이에요.", 409)

        if action == "call":
            conn.execute(
                "UPDATE tickets SET status = 'called', called_at = ?, call_count = call_count + 1 "
                "WHERE id = ?",
                (iso(now), ticket_id),
            )
        elif action == "seat":
            conn.execute(
                "UPDATE tickets SET status = 'seated', closed_at = ? WHERE id = ?",
                (iso(now), ticket_id),
            )
        else:  # pass
            conn.execute(
                "UPDATE tickets SET status = 'passed', closed_at = ? WHERE id = ?",
                (iso(now), ticket_id),
            )
        row = fetch_ticket_by_id(conn, ticket_id)
        view = owner_view(conn, row, now)
        snap = session_snapshot(conn, now)
    return jsonify(
        ok=True,
        ticket=view,
        stats={
            "waiting": snap["counts"]["waiting"],
            "called": snap["counts"]["called"],
            "seated": snap["counts"]["seated"],
            "passed": snap["counts"]["passed"],
            "cancelled": snap["counts"]["cancelled"],
            "total": sum(snap["counts"].values()),
        },
    )


@app.post("/api/owner/settings")
@owner_required
def api_owner_settings():
    if not request.is_json:
        return json_error("bad_request", "JSON 요청만 받아요.", 415)
    payload = request.get_json(silent=True) or {}
    value = payload.get("open")
    if isinstance(value, bool):
        is_open = value
    elif value in (0, 1):
        is_open = bool(value)
    else:
        return json_error("invalid_request", "open 값은 true 또는 false여야 해요.", 400)

    now = now_kst()
    with tx() as conn:
        prepare_session(conn, now)
        set_setting(conn, "is_open", "1" if is_open else "0")
        snap = session_snapshot(conn, now)
    return jsonify(
        ok=True,
        is_open=snap["is_open"],
        waiting_count=snap["waiting_count"],
        next_seq_code=snap["next_seq_code"],
    )


@app.post("/api/owner/reset")
@owner_required
def api_owner_reset():
    now = now_kst()
    with tx() as conn:
        expire_called(conn, now)
        advance_session(conn, now, cancel_active=True)
        set_setting(conn, "is_open", "1")
        snap = session_snapshot(conn, now)
    return jsonify(
        ok=True,
        is_open=snap["is_open"],
        waiting_count=snap["waiting_count"],
        called_count=snap["called_count"],
        next_seq_code=snap["next_seq_code"],
        counts=snap["counts"],
        server_time=snap["server_time"],
    )


# --------------------------------------------------------------------------
# QR (현재 접속 주소 기준)
# --------------------------------------------------------------------------
def _qr_fallback_svg(size: int, message: str) -> str:
    message = (message or "").replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{size}" height="{size}" '
        f'viewBox="0 0 480 480" role="img" aria-label="QR 준비 안내">'
        '<rect width="480" height="480" rx="24" fill="#FAF7F0" stroke="#1E2B33" stroke-width="6"/>'
        '<rect x="40" y="40" width="120" height="120" rx="12" fill="none" stroke="#1E2B33" stroke-width="14"/>'
        '<rect x="320" y="40" width="120" height="120" rx="12" fill="none" stroke="#1E2B33" stroke-width="14"/>'
        '<rect x="40" y="320" width="120" height="120" rx="12" fill="none" stroke="#1E2B33" stroke-width="14"/>'
        f'<text x="240" y="232" text-anchor="middle" font-family="sans-serif" font-size="28" '
        f'font-weight="700" fill="#1E2B33">QR 준비 중</text>'
        f'<text x="240" y="272" text-anchor="middle" font-family="sans-serif" font-size="19" '
        f'fill="#4A5D68">{message}</text>'
        "</svg>"
    )


def _qr_requested_size() -> int:
    size_raw = request.args.get("size", "480")
    try:
        size = int(size_raw)
    except ValueError:
        size = 480
    return max(120, min(2000, size))


def _qr_svg_response(target_url: str, size: int, aria_label: str, cache_control: str):
    """target_url을 담은 QR SVG 응답. qrcode 미설치 시 안내 SVG를 돌려준다."""
    try:
        import qrcode
        from qrcode.constants import ERROR_CORRECT_M
    except Exception:  # pragma: no cover - requirements 설치 전
        svg = _qr_fallback_svg(size, "pip install -r requirements.txt 후 다시 열어 주세요")
        response = app.make_response((svg, 200, {"Content-Type": "image/svg+xml; charset=utf-8"}))
        response.headers["Cache-Control"] = "no-store"
        return response

    qr = qrcode.QRCode(version=None, error_correction=ERROR_CORRECT_M, border=4, box_size=1)
    qr.add_data(target_url)
    qr.make(fit=True)
    matrix = qr.get_matrix()
    n = len(matrix)

    # 한 줄에서 이어지는 검은 칸은 하나의 가로 막대로 합쳐 SVG path를 짧게 만든다.
    parts: list[str] = []
    for y, row in enumerate(matrix):
        x = 0
        while x < n:
            if row[x]:
                start = x
                while x < n and row[x]:
                    x += 1
                parts.append(f"M{start} {y}h{x - start}v1h{-(x - start)}z")
            else:
                x += 1
    path_data = "".join(parts)
    svg = (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{size}" height="{size}" '
        f'viewBox="0 0 {n} {n}" shape-rendering="crispEdges" role="img" '
        f'aria-label="{aria_label}">'
        f'<rect width="{n}" height="{n}" fill="#FFFFFF"/>'
        f'<path d="{path_data}" fill="#1E2B33"/>'
        "</svg>"
    )
    response = app.make_response((svg, 200, {"Content-Type": "image/svg+xml; charset=utf-8"}))
    response.headers["Cache-Control"] = cache_control
    return response


def _owner_qr_response():
    return _qr_svg_response(
        url_for("owner_page", _external=True),
        _qr_requested_size(),
        "토오즈 사장님 카운터 QR 코드",
        "no-store",
    )


@app.get("/api/qr.svg")
def api_qr_svg():
    """기본은 손님용(/) QR. ?target=owner 면 사장님 화면(/owner) QR."""
    target_kind = (request.args.get("target") or "guest").strip().lower()
    if target_kind == "owner":
        return _owner_qr_response()
    return _qr_svg_response(
        url_for("guest_entry", _external=True),
        _qr_requested_size(),
        "토오즈 웨이팅 QR 코드",
        "public, max-age=300",
    )


@app.get("/api/qr-owner.svg")
def api_qr_owner_svg():
    """/api/qr.svg?target=owner 와 같은 사장님 QR 별칭 주소."""
    return _owner_qr_response()


# --------------------------------------------------------------------------
# 에러 핸들러
# --------------------------------------------------------------------------
@app.errorhandler(404)
def handle_404(_err):
    if request.path.startswith("/api/"):
        return json_error("not_found", "찾을 수 없어요.", 404)
    return redirect(url_for("guest_entry"))


@app.errorhandler(405)
def handle_405(_err):
    if request.path.startswith("/api/"):
        return json_error("method_not_allowed", "허용되지 않는 방식이에요.", 405)
    return json_error("not_found", "찾을 수 없어요.", 404)


@app.errorhandler(500)
def handle_500(_err):
    if request.path.startswith("/api/"):
        return json_error("server_error", "서버에 문제가 생겼어요. 잠시 뒤 다시 시도해 주세요.", 500)
    return ("서버에 문제가 생겼어요.", 500)


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "5000"))
    app.run(host="0.0.0.0", port=port, debug=False)
