# ☕ TOEZ 번호 없는 QR 웨이팅 (Flask + SQLite)

수원 행궁동 카페 **토오즈(TOEZ)** 매장에서 손님이 QR을 찍어 실제로 쓰는 웨이팅 웹앱입니다.

- **개인정보 수집 0개** — 전화번호·이메일 없이 `호출 이름(별명 가능)`과 `인원수(1~6명)`만 저장
- **예상 대기(분) 없음** — 현재 대기 팀수 · 내 앞 팀 · 호출 후 5분 카운트다운만 표시
- **호출 알림** — 레몬색 반짝 화면 + 차임 소리(Web Audio) + 진동(`navigator.vibrate`) + 브라우저 알림(Notification API)
- **호출 후 5분** 안에 입장하지 않으면 서버가 자동 패스 처리

## 화면

| 주소 | 누가 | 설명 |
| --- | --- | --- |
| `/` | 손님 | QR 접속 첫 화면 — 인원수·호출 이름 입력 → 대기표 발급 |
| `/t/<token>` | 손님 | 내 대기표 (이 토큰 주소를 아는 사람만 조회·취소 가능) |
| `/owner` | 사장님 | `OWNER_PIN` 로그인 → 호출 / 재호출 / 입장 / 패스 / 접수 마감 / 오늘 마감·초기화 |
| `/qr` | 사장님 | 매장 부착용 A4 손님 QR 안내판 (인쇄 버튼) — QR은 현재 접속 주소로 자동 생성 |
| `/qr-owner` | 사장님 | **사장님 전용 카운터 QR** — 찍으면 바로 `/owner` 로그인·관리 화면으로 이동 (A4 / 작은 카드 A5 인쇄) |
| `/api/qr.svg?target=owner` | 사장님 | 사장님 QR SVG (`/api/qr-owner.svg` 별칭 주소도 있음) |

## 폴더 구조

```
app.py                   Flask 서버 (페이지 + JSON API + QR SVG + SQLite)
requirements.txt         Flask / gunicorn / qrcode
Procfile · Dockerfile · render.yaml
templates/
  guest.html             /, /t/<token>  (등록 폼 + 나의 대기표)
  owner.html             /owner          (PIN 로그인 → 카운터)
  qr.html                /qr             (인쇄용 손님 QR 안내판)
  qr_owner.html          /qr-owner       (사장님 전용 카운터 QR · A4/A5 인쇄)
static/
  style.css  guest.js  owner.js  qr.js  qr-owner.js
  fonts/                 Pretendard / Barlow Condensed / JetBrains Mono (자체 호스팅)
  manifest.webmanifest   홈 화면 추가용 PWA 매니페스트
  icon-*.png  apple-touch-icon.png  favicon.svg
data/                    SQLite 파일 위치 (기본 data/toez_waiting.db)
```

## 로컬에서 바로 켜 보기

```bash
cd toez-waiting-webapp
python3 -m venv .venv && source .venv/bin/activate     # Windows: .venv\Scripts\activate
pip install -r requirements.txt
OWNER_PIN=1234 python app.py
```

- 손님 화면: http://localhost:5000/
- 사장님 화면: http://localhost:5000/owner (PIN `1234`)
- QR 안내판(손님용): http://localhost:5000/qr
- 사장님 카운터 QR: http://localhost:5000/qr-owner

## 환경변수

| 이름 | 기본값 | 설명 |
| --- | --- | --- |
| `OWNER_PIN` | `1234` | 사장님 화면 PIN. **배포 전 꼭 바꾸세요.** (5회 연속 실패 시 60초 잠금) |
| `DB_PATH` | `data/toez_waiting.db` | SQLite 파일 경로 |
| `CALL_WINDOW_SECONDS` | `300` | 호출 후 자동 패스까지 기다리는 시간(초) |
| `SECRET_KEY` | (자동 생성·DB 저장) | 세션 쿠키 서명 키. 직접 지정해도 됨 |
| `COOKIE_SECURE` | Render면 자동 `1` | HTTPS 전용 쿠키 강제 여부 |
| `RATE_LIMIT_TICKETS` | `60` | 같은 IP에서 10분 동안 만들 수 있는 대기표 수 (0 = 제한 없음) |
| `PORT` | `5000` | `python app.py` 로 띄울 때의 포트 |

## API 요약

| 메서드 | 경로 | 설명 |
| --- | --- | --- |
| GET | `/api/status` | 공개: 접수 열림/마감, 대기 팀수, 다음 번호 |
| POST | `/api/tickets` | `{name, party_size}` → `token`, `seq_code` 발급 |
| GET | `/api/tickets/<token>` | 내 대기표 상태 · 내 앞 팀수 · 호출 남은 초 |
| POST | `/api/tickets/<token>/cancel` | 손님 본인 취소 |
| POST | `/api/owner/login` · `/logout` | `{pin}` → 세션 쿠키 |
| GET | `/api/owner/tickets` | 대기·호출 목록 + 최근 정리 내역 + 통계 |
| POST | `/api/owner/tickets/<id>/action` | `{action: "call" \| "seat" \| "pass"}` |
| POST | `/api/owner/settings` | `{open: true \| false}` 접수 열기/마감 |
| POST | `/api/owner/reset` | 오늘 마감·번호 초기화 (남은 대기 취소, 번호 `#01`부터) |
| GET | `/api/qr.svg?size=480` | 현재 접속 주소(`/`)를 담은 손님용 QR SVG |
| GET | `/api/qr.svg?size=480&target=owner` | 현재 접속 주소의 `/owner`를 담은 사장님 QR SVG (`/api/qr-owner.svg` 별칭) |
| GET | `/healthz` | 헬스 체크 |

## 배포

`render.yaml`(Blueprint) 또는 `Procfile`·`Dockerfile` 이 그대로 들어 있습니다.
처음 배포하는 분은 함께 제공되는 **`toez-waiting-guide.md`** 를 따라 하세요. (Render 무료 배포 5단계, PIN 설정, `/qr` 인쇄, iOS/Android 알림 안내, 비용·주의사항)
