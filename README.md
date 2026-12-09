# Strategy Poker (임시 프로젝트명)

포커 족보에 **한정된 카드 자원 관리**, **상대 패 추론**, **특수 카드(조커/미러)** 를 결합한 2인 온라인 전략 카드 게임입니다.
게임 도중 새 개인 카드를 얻지 않고, 처음 받은 14장을 최대 7라운드에 걸쳐 소모합니다. 베팅·칩은 없습니다.

## 게임 규칙

- 카드 56장: 일반 52 + 조커 2 + 미러 2. 각자 일반 12장 + 조커 1 + 미러 1 = 14장, 남은 일반 28장은 공용 덱(특수 카드 미포함).
- 매 라운드 공용 카드 4장 공개 → **밴 선택** → 각자 개인 카드 2장 비공개 제출(취소/변경 불가) → 양측 제출 완료 시 동시 공개.
- **중앙 카드 밴**: 각자 공용 카드 4장 중 1장을 비공개로 골라 확정합니다. 그 카드는 **상대방만** 사용할 수 없고, 밴한 본인은 그대로 사용합니다. 양측이 같은 카드를 밴해도 됩니다. 확정 전에는 바꿀 수 있지만 확정 후에는 바꿀 수 없고, 양측이 모두 확정해야 동시에 공개되며 그때부터 개인 카드를 고를 수 있습니다. 밴은 그 라운드에만 적용됩니다.
- 족보 판정: **자신에게 밴되지 않은 공용 카드 3장 + 자신이 낸 개인 카드 2장 = 정확히 5장**. 플레이어마다 쓸 수 있는 공용 카드가 다를 수 있어 각자 따로 계산합니다. 승리 1점, 패배/무승부 0점.
- 밴된 공용 카드도 공개·소모된 카드라 카드 기록에 포함되고, 이후 라운드에 다시 나오지 않습니다.
- **조커**: 가장 높은 족보를 만드는 일반 카드 52종 중 하나로 자동 변환(해당 라운드만). 밴이 적용된 자신의 공용 카드 3장을 기준으로 계산합니다.
- **미러**: 함께 낸 개인 카드 1장의 숫자·문양 복제(공용/상대 카드 복제 불가). 조커와 함께 내면 조커의 변환 결과를 복제.
- 족보(높음→낮음): 파이브 오브 어 카인드 > 로열 플러시 > 스트레이트 플러시 > 포카드 > 풀하우스 > 플러시 > 스트레이트 > 트리플 > 투페어 > 원페어 > 하이카드. A-2-3-4-5 허용, K-A-2-3-4 불가, 문양 우열 없음.
- 최대 7라운드. **점수 차 > 남은 라운드 수** 이면 즉시 종료. 최종 동점은 무승부.

## 기술 스택

Node.js + Express + Socket.IO (서버), HTML5/CSS3/Vanilla JS (클라이언트). 게임 상태는 서버 메모리, 계정·전적은 Postgres(`pg`, 선택). Google 로그인 검증은 `google-auth-library`. 테스트: `node:test` + `socket.io-client`.

## 프로젝트 구조

```
server/            index.js(Express+Socket.IO) · socket/(이벤트 핸들러)
  game/            Game.js(상태 머신·판정 진행) Room.js Deck.js Player.js RoomManager.js Matchmaker.js(빠른/랭크 대기열)
  ai/              bot.js(AI 상대)
  accounts/        google.js(ID 토큰 검증) store.js(Postgres / 메모리 저장소)
  utils/           errors.js validate.js
shared/            constants.js(규칙 수치·족보표) cards.js specialCards.js pokerEvaluator.js ranked.js(티어·MMR·시즌)
                   → 서버와 브라우저(미리보기)가 같은 모듈을 사용. 최종 판정은 서버만 수행
public/            index.html · css/ · js/(app.js UI, cardView.js 카드 렌더) · assets/cards/(카드 에셋·매핑)
tests/             카드 · 족보 · 게임 진행 · Socket.IO 온라인/보안 테스트
render.yaml        Render 배포 설정
```

라운드 수, 분배 수량, 족보 순위는 `shared/constants.js`의 `RULES` / `HAND_RANKS`에서 조정합니다. 게임 이름은 `public/index.html`의 title과 `public/js/app.js`의 `GAME_NAME`.

## 로컬 실행

```bash
npm install
npm start        # http://localhost:3000  (PORT 환경변수 우선)
npm run dev      # 파일 변경 시 자동 재시작
npm test
```

## 브라우저 창 2개로 멀티플레이 테스트

1. `http://localhost:3000` 을 연다 → 닉네임 입력 → **방 만들기**.
2. 두 번째 **창/탭**(세션은 탭별 `sessionStorage`에 저장되므로 같은 브라우저의 다른 탭 가능)에서 같은 주소를 열고 닉네임 입력 후 방 코드 입력(또는 대기실의 **초대 링크 복사**로 연 주소) → **방 코드로 입장**.
3. 양쪽이 **준비** → 방장이 **게임 시작**.
4. 새로고침해도 같은 탭에서는 자동 재접속되어 라운드·패·승점·제출 상태가 복구됩니다.

## GitHub 연결

```bash
git init
git add .
git commit -m "Initial commit"
git branch -M main
git remote add origin https://github.com/<user>/<repo>.git
git push -u origin main
```

## Render 배포

1. Render 대시보드 → **New → Web Service** → GitHub 저장소 선택 (`render.yaml`이 있으면 Blueprint로도 가능).
2. Runtime `Node`, Build `npm install --omit=dev`, Start `npm start`, Health Check `/healthz`, Plan `Free`.
3. Render가 `PORT`를 주입하며 서버는 `0.0.0.0`에서 수신합니다. 별도 DB/유료 API 불필요.

## 빠른 대전 / Google 로그인 / 전적

- **빠른 대전**: 메인 화면의 `빠른 대전`을 누르면 서버 대기열(메모리)에 들어가고, 두 명이 모이면 방이 자동으로 만들어져 바로 게임이 시작됩니다. 방 코드 방식도 그대로 쓸 수 있습니다.
- **Google 로그인(선택)**: Google Identity Services 버튼으로 받은 ID 토큰을 서버가 `google-auth-library`로 검증합니다(서명·만료·대상 클라이언트 ID 확인). 클라이언트 보안 비밀번호(secret)는 쓰지 않습니다. 저장하는 값은 Google 계정 고유 ID(`sub`)와 닉네임뿐이고, 이메일과 실명은 저장하지 않습니다. 로그인 세션 토큰은 해시로만 DB에 저장되며 30일 후 만료됩니다.
- **전적**: 로그인한 플레이어가 게임을 끝까지 마치면 승/패/무가 기록됩니다. 중간에 나간 게임과, 같은 계정이 양쪽 자리에 앉은 게임은 기록하지 않습니다.
- **DB**: `DATABASE_URL`(Postgres)이 있으면 테이블(`sp_users`, `sp_sessions`, `sp_games`)을 시작 시 자동으로 만듭니다. 없으면 메모리에 저장되어 재시작 시 사라집니다.

## 랭크 게임 · MMR · 시즌

- **빠른 대전과 랭크 게임은 별도 대기열**입니다. 랭크는 Google 로그인이 필요하고, 비슷한 MMR끼리 매칭합니다(허용 차이 150점에서 시작해 대기 1초마다 25점씩 넓어짐). 같은 계정끼리는 매칭되지 않습니다.
- **MMR**: Elo 방식, 시작 1000점. 배치 5판 동안은 K=64, 이후 K=32. 무승부는 0.5승으로 계산합니다.
- **티어**: 브론즈(~899) → 실버(900+) → 골드(1100+) → 플래티넘(1300+) → 조커(1500+). 배치 5판을 마치기 전에는 "배치 중"으로 표시됩니다.
- **시즌**: 매달 1일 0시(한국 시간)에 새 시즌이 시작됩니다. 새 시즌 MMR = 1000 + (지난 시즌 MMR − 1000) ÷ 2, 배치 5판을 다시 치릅니다. 지난 시즌 기록은 그대로 남습니다.
- **순위표**: 현재 시즌에서 배치를 마친 상위 50명(닉네임·티어·MMR·전적). 계정 ID는 보내지 않습니다.
- **기권**: 랭크/빠른 대전에서 게임 중 방을 나가면 기권패입니다. 랭크는 접속이 끊긴 뒤 90초 안에 돌아오지 않아도 기권패입니다. 랭크는 재대결이 없습니다.
- 수치는 `shared/ranked.js`의 `RANKED` / `TIERS`에서 바꿀 수 있습니다.

## AI 대전 (연습용)

- **AI 대전**: 쉬움 / 보통 / 어려움 / 마스터 / ★조커(특별 도전). 서버에서 워커 스레드로 돌며, 조커를 제외한 AI는 사람과 똑같이 자기 자리의 공개 정보(`viewFor`)만 봅니다.
  - 보통: 상대 패를 확률로 추정해 이번 라운드 승률을 계산하고 강한 카드를 조금 아낍니다.
  - 어려움: 상황에 따라 다시 계산하는 카드 가치, 상대 성향 추론, **게임 전체 승률** 기준 판단(필요하면 라운드를 일부러 포기), 1라운드 앞 탐색.
  - 마스터: 공정한 정보 조건에서 가장 강한 AI. 더 많은 표본, 2라운드 앞 탐색, 종반 정밀 탐색, 예측 방지용 혼합 전략.
  - 조커: 마스터보다 큰 탐색 + 상대 개인 패 일부 열람. 열람 비율은 서버 환경변수 `AI_JOKER_PEEK`(0~100, 기본 100)이며, 도전 전에 화면에 안내합니다. 열람 카드는 게임 시작 때 고정되고, 미공개 밴·제출 카드·미래 공용 카드 순서는 조커도 알 수 없습니다.
  - AI **성향**(공격형·수비형·실리형·분석형·변칙형·적응형)은 게임마다 무작위로 정해지고 그 게임 동안 유지됩니다. 밴과 제출 모두에 반영됩니다.
  - 구조·알고리즘·실측 결과는 [`docs/AI_REPORT.md`](docs/AI_REPORT.md)에 있습니다. 기존 AI는 비교용으로 `server/ai/legacyBot.js`에 보존돼 있습니다.
- AI 대전은 연습용이라 전적·MMR에 반영하지 않습니다.
- 서버 옵션: `AI_WORKERS`(AI 연산 워커 수, 기본 1), `AI_JOKER_PEEK`(조커 열람 %, 기본 100).

### AI 자동 대전 시뮬레이터 (개발자용, 로컬 전용)

실제 `Game` 규칙(밴·제출·조커/미러·판정·승점·조기 종료)으로 AI끼리 대량 대전합니다. 같은 분배를 자리를 바꿔 두 번씩 둡니다.

```
npm run sim -- --games 200 --a master --b hard --jobs 4
npm run sim -- --games 100 --a joker --b master --peek 50 --seed 7 --out tools/results/joker50.json
npm run sim -- --games 100 --a hard --b legacy-hard --style-a analytic --out tools/results/h.csv
npm run sim -- --games 100 --a master --b master --force quads --no-swap   # 강제 분배 개발자 테스트
npm run bench -- --set all --games 200 --jobs 8                            # 난이도·기존AI·열람비율 표
npm run bench -- --set styles --games 150 --jobs 8                         # 성향 간 표
```

옵션: `--games` 분배 수, `--a/--b` 난이도(`easy|normal|hard|master|joker|legacy-easy|legacy-normal|legacy-hard`), `--style-a/--style-b`(6성향 또는 `random`), `--peek` 조커 열람 %, `--seed` 시드(같으면 같은 결과), `--no-swap`, `--force quads|aces4|trips`, `--budget` 결정당 시간 제한(ms, 기본 없음=재현 가능), `--jobs` 병렬 수, `--out` `.json`(요약+전체 기록) 또는 `.csv`, `--verbose` 라운드별 출력. 결과 폴더 `tools/results/`는 git에 올리지 않습니다.

### 설정 방법

1. **Google Cloud Console → API 및 서비스 → 사용자 인증 정보 → OAuth 클라이언트 ID(웹 애플리케이션)**에서 **승인된 JavaScript 원본**에 Render 주소(`https://<서비스>.onrender.com`)와 `http://localhost:3000`, `http://localhost`를 등록합니다. 클라이언트 ID는 `server/accounts/google.js`에 기본값으로 들어 있고, `GOOGLE_CLIENT_ID` 환경변수로 바꿀 수 있습니다.
2. **DB**: Neon 또는 Supabase에서 무료 Postgres를 만들고 접속 문자열을 Render → 서비스 → **Environment**의 `DATABASE_URL`에 넣습니다. Supabase는 Render에서 IPv4로 접속해야 하므로 **Connection pooler(Session/Transaction) 주소**를 사용하세요. 접속 문자열에는 비밀번호가 들어 있으니 코드나 GitHub에 올리지 마세요.
3. 로컬에서 DB를 쓰려면 `.env`에 `DATABASE_URL`을 적고 `node --env-file=.env server/index.js`로 실행합니다.

## 카드 에셋 교체

기본값은 HTML/CSS/SVG로 그린 임시 카드(외부 이미지·유료 에셋 없음). 실제 이미지를 쓰려면 파일을 `public/assets/cards/`에 넣고 `public/assets/cards/cardMap.js`의 `files`에 매핑합니다.

```js
window.CARD_ASSETS.files = { SA: '/assets/cards/SA.png', S10: '/assets/cards/S10.png', JOKER: '/assets/cards/joker.png', MIRROR: '/assets/cards/mirror.png', BACK: '/assets/cards/back.png' };
```
키: `S/H/D/C` + `A,2..10,J,Q,K`, `JOKER`, `MIRROR`, `BACK`. 빠진 키는 자동으로 임시 카드로 대체되어 일부만 교체해도 동작합니다. 게임 로직 수정은 필요 없습니다. 에셋을 추가할 때는 라이선스를 먼저 확인하세요.

## 디자인 / 폰트

픽셀 아트 테마입니다. 색상과 픽셀 크기(`--px`)는 `public/css/style.css` 맨 위 `:root`에서 바꿀 수 있습니다. 문양·조커·미러 아이콘은 `public/js/cardView.js`의 `BITMAPS`(`#` = 픽셀)로 그립니다.
폰트는 `public/assets/fonts/PFStardust.ttf`(PF스타더스트 3.0)를 사용합니다.
BGM은 `public/assets/audio/title.mp3`(메인·대기실), `game.mp3`(게임 중)이며 같은 이름으로 파일만 바꾸면 교체됩니다. 효과음은 `public/js/audio.js`에서 WebAudio로 합성합니다(파일 없음). 브라우저 정책상 첫 클릭 이후부터 소리가 나며, 화면의 `BGM` / `효과음` 버튼으로 끌 수 있습니다(브라우저에 저장). 공개 배포 전 폰트 라이선스(재배포·웹폰트 사용 허용 여부)를 확인하세요.

## 서버 권한 / 보안 요약

서버가 셔플·분배·밴 검증·제출 검증·조커/미러 계산·판정·승점·종료를 모두 수행합니다. 클라이언트에는 본인 패와 공개 정보만 전송하며(상대 미사용 카드, 미공개 제출 카드, 양측 확정 전의 상대 밴 대상, 미래 공용 카드, 덱 순서, 상대 토큰 제외), 소켓이 속한 방/플레이어는 서버가 바인딩한 값만 사용합니다. 닉네임은 서버에서 정제하고 클라이언트는 `textContent`로만 렌더링합니다.

### 라운드 진행 / 밴 상태

`ROUND_START → BAN_SELECTION → CARD_SELECTION → WAITING_FOR_OPPONENT → REVEAL → ROUND_RESULT`

- 소켓 이벤트 `game:ban {cardId}`: 현재 공용 카드 중 1장만 허용합니다. 오류 코드는 `BAN_PHASE`(밴 단계가 아님), `ALREADY_BANNED`(이미 확정함), `BAD_BAN`(현재 공용 카드가 아님)입니다. 밴 단계에서 `game:submit`은 `BAN_PHASE`로 거부합니다.
- `room:state`의 `game.ban = { mine, opponentConfirmed, opponent }`. `opponent`는 양측이 모두 확정한 뒤에만 채워지고, 그 전에는 재접속해도 `null`입니다. 라운드 기록에는 `me.banned` / `opponent.banned`가 남습니다.
- 화면: 밴 단계에서는 공용 카드를 클릭해 고르고(BAN 표시) **밴 확정**을 누릅니다. 공개 후 표시는 `⛔ 상대 사용 불가`(내 밴), `✖ 내 사용 불가`(상대 밴, 어둡게), `⛔✖ 양측 사용 불가`(같은 카드)입니다. 예상 족보는 상대가 밴한 카드를 빼고 계산하며, 서버와 같은 `evaluateWithBan`을 씁니다.

## 테스트

`npm test` — 카드(56장·분배·ID 불변), 족보(11종·A-2-3-4-5·순환 불가·키커·무승부·조커/미러/조합·결정성), 게임 진행(7라운드·조기 종료 표·중복 제출/점수 차단·재대결), 밴(서로 다른/같은 카드 밴, 항상 정확히 5장, 조커·미러와 밴 조합, 확정 전 비공개·확정 후 변경 불가, 밴 단계 제출 차단, 예상 족보 = 서버 판정, 라운드마다 초기화·밴 카드 재등장 없음), 온라인(2 클라이언트 전체 흐름·재접속·정보 비공개·밴 동시 공개·밴 중 재접속·위조/타 방 차단), 계정·매칭·랭크, AI(빠른 판정기 = 공용 판정기, 전 난이도 합법 밴/제출·조기 종료, 숨은 정보 변경에도 같은 결정, 조커 열람 범위·고정, 같은 시드 재현, 시간 초과·워커 대체, AI 게임 동시 진행 중 서버 응답).

## 현재 구현된 기능

빠른 대전 매칭, 랭크 게임(MMR·티어·월간 시즌·순위표), AI 대전(5단계·6성향·연습용), AI 자동 대전 시뮬레이터, Google 로그인(선택), 전적 저장(승/패/무·승률), 방 생성/입장(6자리 코드·초대 링크), 준비·시작, 7라운드 동시 제출·공개, 중앙 카드 밴, 조커/미러, 실시간 예상 족보, 족보표, 라운드 기록, 카드 기록 패널, 결과 화면, 재대결, 재접속, 접속 끊김 표시, 모바일 반응형, 공개/비공개 정보 분리.

## 알려진 제한사항

- 게임 상태는 서버 메모리에만 있어 **서버 프로세스가 재시작되면(Render 무료 플랜 슬립 포함) 진행 중 게임과 방이 사라집니다.**
- 모든 플레이어가 끊긴 방은 30분(`ROOM_TTL_MS`) 후 삭제됩니다. 한쪽이 끊겨도 자동 패배 처리되지 않으며 상대는 기다려야 합니다(타임아웃 없음).
- 방 나가기를 누르면 진행 중이던 게임은 폐기되고 남은 플레이어는 대기실로 돌아갑니다.
- 한 세션 토큰은 한 번에 한 소켓만 유지합니다(새 접속이 이전 접속을 대체).
- 매칭 대기열은 서버 메모리에 있어 연결이 끊기거나 서버가 재시작되면 대기가 취소됩니다.
- 랭크 게임 도중 서버가 재시작되면 그 게임은 기록되지 않습니다(결과 없음).
- 밴/제출 단계에 시간 제한이 없어 한쪽이 선택하지 않으면 진행이 멈춥니다(랭크는 접속이 끊긴 경우에만 90초 후 몰수패).
- 확정 전 임시 밴 선택은 같은 탭에서만 새로고침 후 복원됩니다(확정된 밴은 서버에서 복원).
- 카드 이동 애니메이션은 공개 시 뒤집기·공용 카드 딜 효과 정도의 기본형입니다.

## 추후 개선 아이디어

제출 타임아웃/자동 승리 처리, 관전, 효과음, 실제 카드 아트, 방 영속화(Redis 등), 접근성(키보드 선택) 개선, 소켓 입력 스키마 검증 라이브러리 도입.
