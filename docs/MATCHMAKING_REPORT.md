# Rivotal — 리브랜딩 및 매칭·랭크 고도화 보고서

작성일 2026-12-10 · 공식 주소 https://rivotal.onrender.com/

## 1. 변경 및 추가 파일

| 구분 | 파일 | 내용 |
|---|---|---|
| 신규 | `server/game/matchConfig.js` | AI 자동 매칭·조커 티어 인원·시간 제한 설정(기본값 + 환경변수), 빠른 대전 난이도 추첨, 랭크 MMR 구간 → AI 결정 |
| 수정 | `server/game/Matchmaker.js` | 같은 신원 중복 대기 차단, 시즌 불일치 매칭 차단, `takeAiDue`(대기 시간이 지난 대기자를 AI 매칭용으로 꺼냄) |
| 수정 | `server/game/Game.js` | 게임 고유 ID(UUID), 시작 시각·라운드별 밴/제출 시간 기록, 임시 선택, 자동 밴/자동 제출, 양측 동시 기권(무승부), 무효 처리 |
| 수정 | `server/game/Room.js` | 서버 턴 타이머(마감 시각 고정), 시간 초과 처리·연속 횟수, AI 가상 MMR·티어 |
| 수정 | `server/game/Player.js` | 공개 정보에 AI 난이도 표시값(`aiLevel`)·티어 |
| 수정 | `server/socket/index.js` | AI 자동 매칭 실행, 한 계정 1대기열/1게임, 경기 기록 일원화(`recordMatch`), 매칭 로그, 무효 처리, `game:tentative`, 순위표 조커 티어 |
| 수정 | `server/accounts/store.js` | `recordMatch`(게임 ID 유니크 + 한 트랜잭션), `sp_games` 열 추가, `sp_match_log`, AI 상대 전적 |
| 수정 | `server/accounts/challengeStore.js` | 서비스 구분(`SERVICE`) 내보내기 |
| 수정 | `server/index.js` | 설정 로드, `/api/config`에 공개 설정, 10분마다 미완료 챌린지 정리, Rivotal 404 페이지, 로그 문구 |
| 수정 | `shared/ranked.js` | 다이아몬드 티어, 조커 순위 티어, `displayTier` |
| 수정 | `public/index.html` | 제목·메타·canonical·OG/Twitter·아이콘·manifest·JSON-LD·소개문 |
| 신규 | `public/robots.txt`, `sitemap.xml`, `manifest.webmanifest`, `404.html`, `og-image.png`, `favicon.svg`, `favicon-32.png`, `apple-touch-icon.png`, `icon-512.png` | SEO·공유·아이콘 |
| 수정 | `public/js/app.js`, `public/css/style.css` | 이름, 매칭 화면 단순화, 턴 카운트다운·시간 초과 경고, 상대 티어, 티어 범례, 결과 화면 티어 변화, 규칙 안내 |
| 신규 | `tools/match-stats.js` | 통계 집계(읽기 전용 SQL) |
| 신규 | `tools/make-brand-images.js` | 픽셀 로고·아이콘 PNG/SVG 생성(외부 패키지 없음) |
| 신규 | `tests/matchmaking.test.js` | 설정·기록 중복 방지·AI 매칭·조커 티어·타이머 테스트 11개 |
| 수정 | `tests/accounts.test.js`, `tests/ranked.test.js` | 바뀐 동작에 맞춤 |
| 수정 | `README.md`, `render-rivotal.yaml`, `package.json`(설명) | 문서·배포 설정 |

`render.yaml`은 수정하지 않았습니다.

## 2. Rivotal 리브랜딩 적용 사항

- 메인·대기실·게임·결과·로그인·규칙 화면의 로고/제목(`GAME_NAME = 'RIVOTAL'`), 브라우저 탭 제목, 공유 미리보기, 404 안내 페이지, 서버 로그, README.
- 로고 이미지(OG 이미지·아이콘)는 기존 픽셀 스타일(금색 글자·계단식 그림자·문양 4종)로 새로 생성했습니다.
- 족보·장르 설명의 "포커"는 유지했습니다.
- **바꾸지 않은 것**(기존 데이터 유지 목적): 저장소 이름, npm 패키지 이름 `strategy-poker`, DB 테이블 `sp_*`, 쿠키 `sp_guest`, localStorage 키 `sp_*`, 환경변수 이름. 사용자에게 보이지 않습니다.

## 3. 신규 배포 주소 및 외부 설정

- 서비스: Render `rivotal`(무료 플랜, `render-rivotal.yaml`), https://rivotal.onrender.com/. 확인 결과 기존 https://strategy-poker.onrender.com 은 이미 404(서비스 삭제됨)입니다.
- `render-rivotal.yaml`은 주석만 정리(공식 서비스 표기, 선택 환경변수 목록)했고 빌드·실행·플랜·`DATABASE_URL`(`sync: false`) 구조는 그대로입니다.
- 코드에 하드코딩된 주소는 SEO 파일(`index.html`의 canonical/OG, `robots.txt`, `sitemap.xml`)의 `https://rivotal.onrender.com/`뿐입니다. 주소가 바뀌면 이 세 파일을 고칩니다.

## 4. 기존 데이터 유지 방식

- 같은 Postgres(`DATABASE_URL`)를 그대로 씁니다. 스키마 변경은 `create table if not exists` / `add column if not exists` / `create index if not exists`만 사용하고 기존 행을 고치거나 지우지 않습니다.
- 기존 `sp_games` 행은 새 열이 비어 있는(null) 상태로 남고, 새 경기부터 채워집니다. 통계 스크립트는 `game_id`가 있는 행(새 경기)을 기준으로 계산합니다.
- 계정·닉네임·전적·MMR·시즌(`sp_ranked`)·조커 챌린지(`sp_challenges`)·명예의 전당(`sp_hof`, `sp_hof_seq` 격파 순번)·AI 버전 기록은 손대지 않았습니다.
- 실제 확인: 로컬 Postgres에 **이전 버전 형식의 테이블과 데이터**를 만든 뒤 새 서버 초기화를 두 번 실행 → 닉네임·전적·MMR·기존 경기 행 유지 확인(§17).
- 이전 주소의 쿠키(로그인 세션, 비로그인 조커 챌린지 기록 `sp_guest`)는 브라우저가 도메인별로 저장하므로 새 주소로 넘어오지 않습니다. 이전 서비스가 이미 삭제되어 옮길 방법도 없습니다. 로그인 계정의 기록은 DB에 있으므로 새 주소에서 다시 로그인하면 그대로 보입니다. 비로그인 상태로만 남긴 조커 챌린지 개인 기록은 새 주소에서 이어지지 않습니다(전체 통계·명예의 전당에는 이미 포함).

## 5. SEO 적용 사항

- `<title>`: Rivotal — 전략과 심리전의 무료 카드게임
- meta description(요청 문구), `robots: index, follow`, canonical `https://rivotal.onrender.com/`
- Open Graph(`og:title/description/url/image 1200×630/site_name/locale ko_KR`), Twitter `summary_large_image`
- 파비콘 SVG + 32px PNG, Apple touch icon 180px, `manifest.webmanifest`(512px 아이콘), `theme-color`, 모바일 메타(viewport-fit, apple-mobile-web-app-*)
- JSON-LD `VideoGame`(무료, 웹 브라우저)
- 검색 엔진이 읽을 수 있는 HTML 소개문(`<section class="seo-intro">`: h1, 게임 방법, 플레이 모드). 홈 화면 아래에 보이고 게임 중에는 숨깁니다. 검색 순위를 약속하는 문구는 넣지 않았습니다.
- `robots.txt`(전체 허용, `/api/` 제외, sitemap 위치), `sitemap.xml`(메인 1개), 없는 주소는 HTTP 404 + Rivotal 안내 페이지(`noindex`).

## 6. 빠른 대전 AI 자동 매칭 구조

1. `match:join` → 대기열 등록. 서버가 1초마다 `runMatches` 실행.
2. 먼저 실제 유저끼리 짝짓기(`takePair`). **같은 동기 실행 안에서** 이어서 `takeAiDue`가 대기 20초가 지난 사람만 꺼냅니다. 꺼내기 직전에 실제 상대 짝짓기를 다시 했으므로 "직전 재확인"이 보장되고, Node 단일 스레드라 그 사이에 취소·다른 매칭이 끼어들 수 없습니다.
3. 난이도 추첨: 쉬움 20% / 보통 60% / 어려움 20%(마스터·조커 제외). 성향은 기존 AI처럼 6종 중 무작위로 게임 시작 때 정해져 끝까지 유지.
4. 비로그인 허용. 대기 화면에는 모드·경과 시간·탐색 상태·취소 버튼만 표시(AI 안내·카운트다운·팝업 없음). 매칭된 AI는 무작위 닉네임(`server/ai/botNames.js`)을 쓰고, 화면·매칭 알림·결과 화면에 AI 표시를 하지 않습니다(사용자 요청으로 원래 요청서의 '매칭 후 AI 표시' 항목을 철회).
5. 결과는 `sp_games.vs_ai = true`로 기록(통계용), 로그인 유저 전적에는 사람 상대 경기와 합쳐서 반영.

## 7. 랭크 대전 AI 자동 매칭 구조

- 로그인 필수. 실제 유저 MMR 매칭 규칙(허용 차이 150 + 초당 25)은 그대로이며 AI는 같은 방식(위 2단계)으로 마지막에만 배정됩니다.
- 판단 기준은 **현재 시즌 실제 MMR**(표시 티어 아님). 배치 중이면 대기 30초 후 현재 MMR 구간의 AI. MMR 1500 이상은 배치 중이어도 AI 없음. MMR 1500 미만 조커 티어는 AI 가능.
- 대기열에 들어갈 때 시즌·MMR을 읽어 고정하고, 경기 시작 시점의 시즌·시작 MMR로 기록합니다(시즌이 바뀌는 순간 대기 중이면 다시 읽은 뒤 매칭).
- AI는 계정이 없고 순위표에 나오지 않습니다. 경기 결과로 유저 MMR만 Elo로 바뀌고(배치 K=64, 이후 K=32, 무승부 0.5), AI 가상 MMR은 고정입니다. AI 상대로 다이아몬드 진입 가능.
- 연습용 AI 대전·조커 챌린지는 MMR·전적에 넣지 않습니다(기존과 동일).

## 8. 난이도별 AI 가상 MMR

| 유저 MMR | 대기 | AI | 가상 MMR | 표시 티어 |
|---|---:|---|---:|---|
| 0~899 | 20초 | 쉬움 | 800 | 브론즈 |
| 900~1099 | 30초 | 보통 | 1000 | 실버 |
| 1100~1299 | 45초 | 어려움 | 1200 | 골드 |
| 1300~1499 | 60초 | 마스터 | 1400 | 플래티넘 |
| 1500+ | — | 없음 | — | — |
| 배치 중 | 30초 | 위 구간 | 위 구간 | 위 구간 |

## 9. AI 자동 매칭 비활성화 및 범위 변경 방법

Render → rivotal → Environment에 추가하면 재배포(재시작) 후 적용됩니다. 코드 수정 불필요. 이미 시작된 게임은 시작 때의 값(시간 제한·AI 난이도·가상 MMR)을 유지합니다.

| 변수 | 예 | 의미 |
|---|---|---|
| `AI_MATCH_QUICK` | `0` | 빠른 대전 AI 끄기 |
| `AI_MATCH_RANKED` | `0` | 랭크 AI 끄기 |
| `AI_MATCH_RANKED_MAX_MMR` | `1300` | 이 MMR 이상은 AI 없음(1500 → 1300 → 1100 …) |
| `JOKER_TIER_SIZE` | `10` | 조커 티어 인원(순위표 50명과 별개) |
| `TURN_BAN_SEC` / `TURN_SUBMIT_SEC` / `TURN_MAX_TIMEOUTS` | `30` / `120` / `3` | 시간 제한 |
| `MATCH_CONFIG` | JSON | 나머지 전부: 빠른 대전 대기·난이도 확률, 랭크 구간별 범위·난이도·가상 MMR·대기, 배치 대기 등 |

잘못된 값은 무시하고 기본값을 씁니다(테스트로 확인). 현재 적용 값은 `/api/config`의 `match`에서 볼 수 있습니다.

## 10. 다이아몬드 티어 구현

`shared/ranked.js`의 `TIERS`: 브론즈 0~899, 실버 900~1099, 골드 1100~1299, 플래티넘 1300~1499, **다이아몬드 1500+**. 이전의 "조커 = MMR 1500+"를 대체합니다. 화면(순위표 범례·프로필·결과·상대 표시)에 반영.

## 11. 조커 상위 5명 판정 방식

- 현재 시즌에서 배치 5판을 마친 플레이어를 순위표와 같은 순서(MMR 내림차순 → 판 수 내림차순 → 계정 고유 번호 오름차순)로 세워 1~5위를 조커로 표시합니다(`displayTier(mmr, rank, size)`). 마지막 기준이 고유하므로 동점이어도 5명을 넘지 않습니다. MMR과 무관합니다.
- 계산은 매 조회 시 DB에서 하므로 순위가 밀리면 즉시 MMR 티어로 돌아가고, 새 시즌에는 그 시즌 순위로 다시 계산됩니다. 조커 챌린지와는 무관합니다.
- 경기 결과 화면은 경기 전/후 티어를 같은 방식으로 계산해 보여 줍니다.

## 12. 시간 제한 및 자동 제출 구조

- 적용: 빠른 대전·랭크(사람 vs 사람, 사람 vs AI), 조커 챌린지(사용자 요청으로 추가 — 시간 초과 기권 = 챌린지 실패). 미적용: 친구 대전, 연습용 AI 대전.
- 밴 30초, 제출 120초. 마감 시각은 서버가 `게임ID:라운드:단계` 단위로 한 번 정하고 양측에 같은 값으로 보냅니다(서버 시각 함께 전송 → 클라이언트 시계 차이 보정). 새로고침·재접속해도 같은 마감 시각을 받습니다. 양측이 모두 행동하면 바로 다음 단계.
- 화면에서 카드를 고르면 `game:tentative`로 서버에 임시 선택을 보냅니다(서버가 합법성 검증, 상대에게는 공개하지 않음). 시간 초과 시 임시 선택을 확정하고 모자라면 자동 선택(밴: 무작위 공용 카드, 제출: 가장 낮은 일반 카드). 자동 선택은 자기 패·공개 정보만 쓰고 AI 탐색을 쓰지 않습니다.
- 연속 시간 초과 3회 = 기권패(양측 동시 도달 시 무승부). 직접 행동하면 0으로 초기화. 시간 초과가 한 번이라도 나면 화면에 "시간 초과 n/3회 연속" 경고.
- 라운드 결과 화면은 30초 후 자동 진행(기권 집계 없음).

## 13. 기권 및 재접속 처리

- 게임 종료는 `Game.forfeit`이 한 번만 적용합니다(이미 끝난 게임은 무시). 방 나가기 기권, 랭크 90초 접속 끊김 기권, 시간 초과 기권 중 먼저 일어난 것 하나만 기록되며 기록 자체도 게임 ID 유니크로 중복되지 않습니다.
- 접속이 끊겨도 타이머는 계속 진행됩니다. 빠른 대전은 끊긴 채로 시간이 지나면 자동 선택이 이어지다 3회 연속이면 기권패, 랭크는 90초 유예와 시간 초과 중 먼저 오는 쪽으로 끝납니다.
- AI 연산 오류·서버 오류로 게임을 이어갈 수 없으면 `voidGame`으로 무효 처리(결과·MMR 미반영, 화면에 무효 안내). 서버 재시작으로 사라진 게임은 기록되지 않습니다(기존과 동일).
- 한 계정(비로그인은 브라우저 쿠키 또는 소켓)은 대기열 하나 또는 진행 중인 매칭 게임 하나만: `ALREADY_QUEUED` / `ALREADY_IN_GAME`. 비동기 MMR 조회 뒤에도 다시 확인합니다.

## 14. DB 스키마 변경 사항 (모두 추가만)

`sp_games` 추가 열: `game_id`(유니크 인덱스), `season`, `vs_ai`, `ai_difficulty`, `ai_style`, `ai_version`, `ai_mmr`, `mmr1_before`, `mmr1_after`, `mmr2_before`, `mmr2_after`, `placement1`, `placement2`, `started_at`, `duration_ms`, `rounds`, `end_reason`, `forfeit_seat`, `timeouts`(jsonb), `timing`(jsonb), `source`. 인덱스: `user1`, `user2`.

신규 테이블 `sp_match_log`: `id, at, mode, user_id, mmr, placement, outcome(human/ai/cancel/disconnect), wait_ms, ai_difficulty, game_id, source`.

경기 기록(전적·랭크·경기 행)은 한 트랜잭션에서 `insert … on conflict (game_id) do nothing` 후 진행하므로 같은 경기가 두 번 반영되지 않습니다.

## 15. 서버 환경변수 변경 사항

필수 변경 없음. 선택 변수는 §9 표. 기존 `DATABASE_URL`, `GOOGLE_CLIENT_ID`, `AI_WORKERS`, `AI_JOKER_PEEK`, `AI_DEBUG_LOG`는 그대로입니다. 통계의 서비스 구분은 Render가 자동으로 넣는 `RENDER_SERVICE_ID`를 씁니다(없으면 `local`).

## 16. 통계 수집 방식

- 대기열에서 나갈 때마다 `sp_match_log` 1행(매칭·AI 배정·취소·끊김, 대기 시간). 경기마다 `sp_games` 1행(§14).
- `node tools/match-stats.js [일수] [서비스ID]`(읽기 전용): 모드별 평균·중앙값 대기, 실제/AI 매칭 비율, 취소율 / 랭크 MMR 구간별 대기·AI 비율 / 난이도별 유저 승률 / 랭크 AI 경기의 MMR 구간별 승률·평균 MMR 변화·배치 경기 수·다이아몬드 진입 수 / 모드별 경기 시간·시간 초과 기권·이탈 비율 / 라운드별 평균 밴·제출 시간과 시간 초과 비율.
- 제외: 자동 테스트는 메모리 저장소라 DB에 쓰지 않음. 로컬 실행은 `source='local'`로 기록되어 기본 집계에서 빠짐. 서비스 ID를 주면 그 서비스 행만 집계. 대시보드는 만들지 않았습니다.

## 17. 실제 테스트 결과

| 항목 | 방법 | 결과 |
|---|---|---|
| 전체 자동 테스트 | `npm test` | **94개 통과, 실패 0** |
| 신규 매칭 테스트 | `tests/matchmaking.test.js` 11개: 설정 기본값·환경변수·잘못된 값·불변, 기록 중복 방지(동시 3회 → 1회)·AI 경기 기록, 조커 5명(동점 포함), 빠른 대전 AI 배정, 대기 중 취소 시 AI 미배정, 랭크 배치 중 AI·가상 MMR, MMR 1500 이상 AI 없음, AI 매칭 끄기, 마감 시각 동일·새로고침 유지, 시간 초과 시 임시 선택 확정·3회 기권 1회만 기록, 직접 행동 시 연속 초기화·친구 대전 무제한 | 통과 |
| 실제 Postgres | 로컬 임베디드 PostgreSQL(19)에 이전 버전 테이블·데이터 생성 → 초기화 2회 → 기존 닉네임·전적·MMR·경기 행 유지, 랭크 AI 경기 동시 3회 기록 → 1회, 열 값(난이도·성향·버전·가상 MMR·시작/종료 MMR·배치·시즌·시간), 사람 대 사람 한 트랜잭션, 10명 동시 경기 합계, 비로그인 AI 경기, 매칭 로그, `tools/match-stats.js` 실행 | 통과 |
| 이전 조커 챌린지 PG 검사 | 동시 격파 순번, 재시작 무효 처리, 24시간 고아 기록 | 통과(이전 단계) |
| 브라우저(로컬 서버, 대기 3초로 단축) | 탭 제목, 매칭 화면(모드·경과 시간·상태·취소만), AI 배정, 밴 카운트다운, 고른 카드만 두고 30초 대기 → 그 카드로 밴 확정·제출 단계 2:00 시작·"시간 초과 1/3" 경고, 순위표 티어 범례(조커 1~5위·다이아몬드), 404/robots/sitemap/manifest/OG 이미지 응답, canonical | 확인 |
| 이미지 | OG 이미지·아이콘 육안 확인 | 확인 |

## 18. 남아 있는 문제점 / 검증하지 않은 항목

- **Render 실서비스에는 아직 배포 확인 전**입니다(푸시 후 Render 자동 배포). 실제 Neon/Supabase DB에서의 마이그레이션은 로컬 PostgreSQL로만 검증했습니다.
- 실제 Google 로그인 상태의 랭크 AI 매칭·결과 화면 티어 변화·다이아몬드 진입은 자동 테스트(메모리 저장소)로만 확인했고 브라우저에서 로그인해 해 보지는 않았습니다.
- 모바일 화면에서 새 요소(카운트다운·경고 문구)는 이번에 따로 확인하지 않았습니다.
- 카카오톡·디스코드 등 실제 공유 미리보기와 검색 노출은 배포 후 외부 서비스에서만 확인 가능합니다.
- 환경변수를 바꾸면 Render가 재시작하며 그때 진행 중이던 게임은 사라집니다(무료 플랜 슬립과 같은 기존 제한).
- 이전 주소의 비로그인 쿠키 기록은 옮길 수 없습니다(§4).
- 기존 `sp_games` 행은 새 열이 비어 있어 AI 여부 등 새 통계에는 포함되지 않습니다.
- 조커 챌린지 도전 횟수 문제: 운영 DB 확인 결과 현재 '진행 중'으로 남은 도전은 없었습니다. 원인(재시작 직전 10분 이내 시작한 도전이 다음 재시작까지 '진행 중'으로 남음)은 10분마다 정리하도록 고쳤습니다.

## 19. 개발자가 직접 진행해야 하는 외부 작업

1. **Google Cloud Console** → API 및 서비스 → 사용자 인증 정보 → OAuth 2.0 클라이언트 ID → **승인된 JavaScript 원본**에 `https://rivotal.onrender.com` 이 있는지 확인(없으면 추가). 이전 주소는 지워도 됩니다. OAuth 동의 화면의 앱 이름을 Rivotal로 바꾸고 싶다면 같은 곳의 "OAuth 동의 화면"에서 수정(검토가 필요할 수 있음).
2. **Google Search Console** → 속성 추가(URL 접두어 `https://rivotal.onrender.com/`) → 소유권 확인(HTML 태그 방식이면 받은 `<meta name="google-site-verification" …>`를 알려 주시면 `index.html`에 넣겠습니다) → Sitemaps에 `sitemap.xml` 제출 → URL 검사로 색인 요청.
3. (선택) 네이버 서치어드바이저에 같은 방식으로 사이트 등록·사이트맵 제출.
4. Render → rivotal: 배포 후 `/healthz`, `/api/config`(`statsPersistent: true` 확인)로 DB 연결 확인. 선택 환경변수는 필요할 때만 추가.
5. 이전 서비스는 이미 삭제된 상태입니다. **Postgres DB는 삭제하지 마세요.**
6. 배포 후 휴대폰으로 메인·매칭·게임 화면과 공유 미리보기(카카오톡 등)를 한 번 확인해 주세요.
