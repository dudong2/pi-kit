# pi-kit

Pi 확장과 앞으로 추가할 리소스를 한곳에서 관리하는 저장소입니다.

| 확장 | 기능 |
| --- | --- |
| [pi-tiny](extensions/pi-tiny/) | 도구 호출과 결과를 접어 보는 간결한 트랜스크립트 |
| [pi-session-search](extensions/pi-session-search/) | `session_query`로 프로젝트별 세션과 도구 결과 검색 |
| [pi-btw](extensions/pi-btw/) | `/btw`로 현재 대화와 별개인 곁질문 열기 |
| [pi-delegate](extensions/pi-delegate/) | `/delegate` 명령이나 `delegate` 도구로 작업을 위임하고, 독립 작업은 병렬 실행 |
| [pi-lsp](extensions/pi-lsp/) | TypeScript/JavaScript, Python, Go, Java, C의 정의·참조·타입·구현체 탐색 |

## 스킬

- [aside](skills/aside/SKILL.md): 일반 웹 탐색, 페이지 직접 확인, Ultrabrowse 심층 조사를 한 스킬에서 처리합니다. `/skill:aside <요청>`은 일반 탐색, `/skill:aside --deep-research <요청>`은 명시적인 심층 조사입니다. 일반 탐색 중 근거가 부족하더라도 사용자 요청 없이 심층 모드로 올리지 않습니다. 로컬 Aside에서 주간 Pro 크레딧을 먼저 사용하고, 잔액이 0으로 확인되면 연결된 ChatGPT 구독으로 전환합니다. 일반 탐색은 GPT-6.2 Sol / Medium, 심층 조사는 GPT-6.3 Astra / Ultrabrowse를 사용하며, 전환 시에도 모델과 모드는 그대로입니다. 백그라운드 작업용 라이트 모델은 Aside 앱 설정을 유지합니다. `aside exec`에는 라이트 모델이나 제공자를 작업별로 고정하는 옵션이 없고, 페이지를 직접 확인하는 `aside repl`에는 모델 선택이 필요 없습니다.

`aside` 스킬은 설치된 CLI의 `aside guide`를 따르므로 별도 `aside-browser` 스킬이나 MCP 연결이 필요 없습니다. 이전 `/skill:deep-research`와 `/skill:aside-web` 호출은 `/skill:aside`로 바꾸세요. 외부 `aside-browser`가 설치된 환경은 `/skill:aside` 로딩을 확인한 뒤 기존 스킬을 제거해도 됩니다.

크레딧 조회 실패·알 수 없는 CLI 응답·일반 실행 오류는 소진으로 처리하지 않습니다. Pro 크레딧과 유료 Add-on 잔액이 모두 있으면 Aside가 실행 중 Add-on을 소모할 수 있어 자동 라우팅을 중지합니다. 시작한 작업은 자동 재실행하지 않습니다.

## 설치

Pi 1.12 이상과 Node.js 22.19 이상이 필요합니다.

```sh
pi install git:github.com/dudong2/pi-kit
```

로컬 작업본을 설치하려면 저장소 루트에서 `npm ci`를 실행한 뒤 `pi install "$PWD"`를 사용합니다. Git 설치와 로컬 설치를 동시에 등록하지 마세요.

새 Pi를 시작하거나 열린 세션에서 `/reload`를 실행합니다. 이전에 개별 패키지나 `~/.pi/agent/extensions/`의 래퍼로 확장을 로드했다면, 중복 로딩을 막기 위해 그 등록도 해제합니다.

macOS에서 `pi-session-search`의 공용 로컬 MCP 서버를 사용하려면 다음을 추가로 실행합니다. 서버 없이도 로컬 인덱스를 사용할 수 있습니다.

```sh
node "$HOME/.pi/agent/git/github.com/dudong2/pi-kit/extensions/pi-session-search/src/cli.ts" setup --server-only
```

Pi 데이터 위치를 바꿨다면 `pi list`에 표시되는 설치 경로를 사용합니다. 로컬 작업본에서는 저장소 루트에서 `node extensions/pi-session-search/src/cli.ts setup --server-only`를 실행합니다.

`pi-lsp`는 이미 설치된 언어 서버와 런타임만 사용합니다. 조회에 필요한 도구가 없으면 설치 방법을 안내하고 자동으로 다운로드하지 않습니다. [언어별 설치 방법](extensions/pi-lsp/#설치)을 참고하세요.

## 확장·스킬 선택

`pi config`에서 `pi-kit` 아래 원하는 확장이나 스킬을 선택해 Space로 켜거나 끕니다. 기본값은 개인 설정이며, 프로젝트에서만 바꾸려면 `pi config --local`을 실행합니다. 변경 후 열린 세션에서는 `/reload`를 실행합니다.

설정 파일에 진입점 경로를 직접 지정했다면 `pi-delegate`, `pi-lsp`, `pi-session-search`의 기존 경로에 `src/`를 추가하세요. 예를 들어 `-extensions/pi-lsp/pi-lsp.ts`는 `-extensions/pi-lsp/src/pi-lsp.ts`로 바꿉니다. `pi config`에서 저장한 기존 경로 필터에도 같은 변경이 필요합니다.

## 개발

```sh
npm test
npm run typecheck
```

각 확장의 소스와 Pi 진입점은 `extensions/<이름>/src/`에, 테스트는 `extensions/<이름>/test/`에 둡니다. 진입점은 `src/<이름>.ts`로 이름을 맞추고 루트 및 각 확장의 `package.json`에서 `pi.extensions`에 등록합니다. 스킬이나 테마를 추가할 때는 루트 `skills/` 또는 `themes/`와 해당 `pi` 매니페스트 항목을 사용합니다. 세션 원본, 검색 인덱스, 로컬 프로젝트 마커는 저장소에 넣지 않습니다.
